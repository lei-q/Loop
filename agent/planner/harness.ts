/**
 * The general agent loop, on pi-agent-core: real multi-turn messages, tool calls, streamed text.
 * Everything else in agent/ uses it only through `runAgent` (pi moves fast; when its API
 * changes, this is the file to change).
 *
 * Tools are described with zod (like the rest of agent/) and handed to pi as JSON Schema.
 */
import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { isContextOverflow, normalizeContext } from "@earendil-works/pi-ai";
import { piStream } from "../models/lens";
import { operationKey, toolFailed } from "./tool-outcome";
import { withRetry } from "../models/retry";
import { isRequestRefused } from "../models/thinking";
import { lensResult } from "../../shared/lens";
import type { AssistantMessage, ImageContent, Message, TextContent, ToolCall, Usage as PiUsage } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { PiRoute } from "../models/pi-models";
import type { Usage } from "../models/router";
import { isTemperatureRejection, learnTemperatureRejected, temperatureFor } from "../models/temperature";

/** A tool an answer used: what it was asked and what it answered (both cut short), kept with the answer. */
export interface ToolRecord {
  name: string;
  args: unknown;
  result: string;
  isError: boolean;
}

export interface HarnessMessage {
  role: "user" | "assistant";
  text: string;
  images?: { data: string; mimeType: string }[];
  /** On an assistant message: what it looked up on the way, put back as real tool calls and results. */
  calls?: ToolRecord[];
}

export interface HarnessTool {
  independentRead?: boolean;
  name: string;
  description: string;
  schema: z.ZodType;
  /** A JSON Schema from somewhere else (an MCP server): used as it is, `schema` is then unused. */
  jsonSchema?: Record<string, unknown>;
  /** `execute` returns `{ content, isError }` (text and images for the model) instead of a value to stringify. */
  raw?: boolean;
  execute: (args: any, signal?: AbortSignal) => Promise<unknown>;
  /**
   * Only bookkeeping (a button, a title): when the message calling it already says the answer,
   * the run ends there instead of asking the model again (a whole extra request).
   */
  final?: boolean;
}

export interface RunOptions {
  checkStop?: (answer: string, retry: boolean) => Promise<string | undefined>;
  retryBaseMs?: number;
  withoutThinking?: (error: Error) => PiRoute["model"];
  isReadOnly?: (name: string) => boolean;
  onToolStart?: (key:string,name:string,args:unknown)=>void;
  onToolResult?: (name:string,args:unknown,details:unknown,failed:boolean,key:string)=>void;
  system: string;
  /** Earlier messages, oldest first. */
  history: HarnessMessage[];
  /** The new user message. */
  prompt: HarnessMessage;
  tools: HarnessTool[];
  route: PiRoute;
  /** Model requests at most (each: one answer, maybe with tool calls). */
  maxTurns: number;
  temperature?: number;
  maxTokens?: number;
  /**
   * Tools that become available during the run (a skill the model loaded asks for web tools):
   * push into this array, and they are there from the next model request on.
   */
  lateTools?: HarnessTool[];
  /** Streamed answer text: `reset` when a new assistant message starts (the old text was a step). */
  onText?: (delta: string, reset: boolean) => void;
  /**
   * Ask the model to think, at this level (none = don't ask). `route.model` must already be the
   * thinking one (thinking.ts `thinkingModel`): pi only sends a thinking request for a model
   * marked as reasoning.
   */
  thinking?: "low" | "medium" | "high";
  /** Streamed thinking text. Some models think unasked: this gets theirs too. */
  onThinking?: (delta: string) => void;
  signal?: AbortSignal;
  /** Checks every tool call before it runs (it may refuse one), and hears how it went. */
  guard?: {
    before: (c: { id: string; name: string; args: unknown }) => Promise<{ block: true; reason: string } | undefined>;
    /** `output`: the text the tool returned (cut short). A `feedback` is added to the result the model sees. */
    after?: (c: { id: string; name: string; args: unknown; isError: boolean; bytes?: number; output?: string }) => void | Promise<{ feedback?: string } | void>;
  };
}

export interface RunResult {
  incomplete?: "turn_limit" | "length" | "verification" | "provider";
  /** The last thing the model said to the user. */
  text: string;
  toolCalls: { name: string; args: unknown }[];
  /** Every tool that finished, in order: how long it took and whether it failed. */
  tools: { id: string; name: string; ms: number; isError: boolean; outcome: "not_executed" | "unknown" | "failed" | "succeeded" }[];
  /** What each tool that finished was asked and answered, for keeping with the answer. */
  log: ToolRecord[];
  usage: Usage;
  turns: number;
}

const EMPTY: PiUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** zod → plain JSON Schema for the provider (no `$schema`: some providers reject it). */
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  return rest;
}

function toAgentTool(t: HarnessTool, answered: () => boolean): AgentTool<any> {
  return {
    name: t.name,
    label: t.name,
    description: t.description,
    // Reuse this per-turn schema for tracing and retries.
    parameters: (t.jsonSchema ??= jsonSchema(t.schema)) as any,
    executionMode: t.independentRead ? "parallel" : "sequential",
    execute: async (_id, params, signal) => {
      let out: unknown;
      try {
        out = await t.execute(params, signal);
      } catch (error) {
        const reason = String(error instanceof Error ? error.message : error);
        const uncertain = error instanceof Error && "outcomeUnknown" in error && error.outcomeUnknown;
        if (!uncertain && !/timed?\s*out|ETIMEDOUT|EPIPE|ECONNRESET|disconnected|connection closed|socket|断开|断连|超时/i.test(reason)) throw error;
        const details = {outcomeUnknown:true, error:"未收到执行回执，请只读核实结果，避免重复操作。"};
        return {content:[{type:"text",text:JSON.stringify(details)}],details,isError:true};
      }
      if (t.raw) {
        const r = out as { content: (TextContent | ImageContent)[]; isError?: boolean };
        return { content: r.content, details: undefined as any, isError: r.isError === true };
      }
      const isError = toolFailed(out);
      return { content: [{ type: "text", text: JSON.stringify(out ?? null) }], details: out, isError, terminate: !isError && !!t.final && answered() };
    },
  };
}

function userMessage(m: HarnessMessage): AgentMessage {
  const images: ImageContent[] = (m.images ?? []).map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
  return { role: "user", content: images.length ? [{ type: "text", text: m.text }, ...images] : m.text, timestamp: Date.now() };
}

function assistantMessage(m: HarnessMessage, route: PiRoute): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: m.text }],
    api: route.model.api,
    provider: route.model.provider,
    model: route.model.id,
    usage: EMPTY,
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

/** The answer text of an earlier turn, with the tools it used before it as real calls and results (so they are not looked up again). */
function historyMessages(m: HarnessMessage, route: PiRoute, index: number): AgentMessage[] {
  if (m.role === "user") return [userMessage(m)];
  const calls = m.calls ?? [];
  if (!calls.length) return [assistantMessage(m, route)];
  const stamp = Date.now();
  const ids = calls.map((_, i) => `hist${index}_${i}`);
  return [
    {
      role: "assistant",
      content: calls.map((c, i) => ({ type: "toolCall", id: ids[i], name: c.name, arguments: c.args && typeof c.args === "object" ? c.args : {} })),
      api: route.model.api,
      provider: route.model.provider,
      model: route.model.id,
      usage: EMPTY,
      stopReason: "toolUse",
      timestamp: stamp,
    } as AssistantMessage,
    ...calls.map((c, i) => ({ role: "toolResult", toolCallId: ids[i], toolName: c.name, content: [{ type: "text", text: c.result }], isError: c.isError, timestamp: stamp }) as Message),
    assistantMessage(m, route),
  ];
}

const RESULT_MAX = 800;
const ARGS_MAX = 400;

/** What a finished tool was asked and answered, cut short: arguments too long to keep whole are not kept. */
function toolRecord(name: string, args: unknown, result: unknown, isError: boolean): ToolRecord {
  const parts: unknown[] = result && typeof result === "object" && "content" in result && Array.isArray(result.content) ? result.content : [];
  const text = parts.map((c) => (c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : "")).join("");
  const keep = args && typeof args === "object" && JSON.stringify(args).length <= ARGS_MAX;
  return { name, args: keep ? args : {}, result: text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}…` : text, isError };
}

const textOf = (m: AssistantMessage) =>
  m.content.filter((c): c is TextContent => c.type === "text").map((c) => c.text).join("").trim();

/** A provider error as an Error the retry logic understands (status in the message). */
function providerError(message: string): Error {
  const e: any = new Error(message);
  const status = message.match(/\b(429|5\d\d)\b/);
  if (status) e.statusCode = Number(status[1]);
  return e;
}

// ---- One request with tools, the conversation kept by the caller ----

/**
 * A turn of a conversation the caller keeps itself (交代一件事: the Rust side drives the phone and
 * holds the steps). `call` is the model calling a tool, `result` what came of it.
 */
export type StepMessage =
  | { role: "user"; text: string; images?: { data: string; mimeType: string }[] }
  | { role: "call"; id: string; name: string; args: Record<string, unknown> }
  | { role: "result"; id: string; name: string; text: string; images?: { data: string; mimeType: string }[]; isError?: boolean };

export interface StepOptions {
  system: string;
  messages: StepMessage[];
  tools: Pick<HarnessTool, "name" | "description" | "schema" | "jsonSchema">[];
  route: PiRoute;
  /** The model must call a tool (no answer in plain text). */
  requireTool?: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface StepResult {
  truncated?: boolean;
  calls: { id: string; name: string; args: Record<string, unknown> }[];
  text: string;
  usage: Usage;
}

const IDENTITY = { attribution: null, userAgent: { custom: "loop-agent" } } as const;

function stepMessages(o: StepOptions): Message[] {
  const now = Date.now();
  const images = (i?: { data: string; mimeType: string }[]): ImageContent[] => (i ?? []).map((x) => ({ type: "image", data: x.data, mimeType: x.mimeType }));
  return o.messages.map((m): Message => {
    if (m.role === "user") {
      const img = images(m.images);
      return { role: "user", content: img.length ? [{ type: "text", text: m.text }, ...img] : m.text, timestamp: now };
    }
    if (m.role === "call") {
      return {
        role: "assistant",
        content: [{ type: "toolCall", id: m.id, name: m.name, arguments: m.args as any }],
        api: o.route.model.api,
        provider: o.route.model.provider,
        model: o.route.model.id,
        usage: EMPTY,
        stopReason: "toolUse",
        timestamp: now,
      } as AssistantMessage;
    }
    return { role: "toolResult", toolCallId: m.id, toolName: m.name, content: [{ type: "text", text: m.text }, ...images(m.images)], isError: !!m.isError, timestamp: now } as Message;
  });
}

/** One model request: the tools it called (if any) and what it said. */
export async function step(o: StepOptions): Promise<StepResult> {
  const { route } = o;
  const context = normalizeContext({
    systemPrompt: o.system,
    messages: stepMessages(o),
    tools: o.tools.map((t) => ({ name: t.name, description: t.description, parameters: (t.jsonSchema ?? jsonSchema(t.schema)) as any })),
  });
  // Anthropic says "any", OpenAI-style APIs "required" (pi's own type only knows auto / none).
  const toolChoice = o.requireTool ? ((route.model.api === "anthropic-messages" ? "any" : "required") as any) : undefined;
  const send = (temperature: number | undefined) =>
    piStream(route.api, route.model, context, {
        apiKey: route.apiKey,
        headers: route.headers,
        temperature,
        maxTokens: o.maxTokens,
        signal: o.signal,
        toolChoice,
        identity: IDENTITY,
      })
      .result();
  let msg = await send(temperatureFor(route.route, o.temperature));
  // A model that takes only its default temperature: remember it, and ask again without ours.
  if (msg.stopReason === "error" && o.temperature !== undefined && isTemperatureRejection(msg.errorMessage)) {
    learnTemperatureRejected(route.route);
    msg = await send(undefined);
  }
  if (msg.stopReason === "error" || msg.stopReason === "aborted") throw providerError(msg.errorMessage || (msg.stopReason === "aborted" ? "已取消" : "模型出错了"));
  const u = msg.usage ?? EMPTY;
  if (process.env.LOOP_DEBUG) console.error(`[loop-agent] step: in ${u.input} cache ${u.cacheRead}/${u.cacheWrite} out ${u.output} stop ${msg.stopReason}`);
  const usage = { inputTokens: u.input + u.cacheRead + u.cacheWrite, cachedTokens: u.cacheRead, outputTokens: u.output };
  if (msg.stopReason === "length") return { calls: [], text: "", truncated: true, usage };
  const calls = msg.content
    .filter((c): c is ToolCall => c.type === "toolCall")
    .map((c) => ({ id: c.id, name: c.name, args: (c.arguments ?? {}) as Record<string, unknown> }));
  return { calls, text: textOf(msg), usage };
}

// Preserve system/tool declarations, current user constraints and call/result pairing.
// Only the provider view is shortened. The full transcript remains available for retries.
function compactView(messages: AgentMessage[]): AgentMessage[] {
  const current = messages.findLastIndex(m => m.role === "user");
  const recent = messages.findLastIndex(m => m.role === "toolResult");
  return messages.map((message, index): AgentMessage => {
    if (message.role === "toolResult") {
      const limit = index === recent ? 6000 : 1200;
      return { ...message, content: message.content.map(part => {
        if (part.type !== "text" || part.text.length <= limit) return part;
        return { type: "text", text: part.text.slice(0, limit) + "…（长结果已缩短，缺失内容须重新核对）" };
      }) };
    }
    if (index < current && message.role === "user" && typeof message.content === "string" && message.content.length > 1200) {
      return { ...message, content: message.content.slice(0, 600) + "…（旧消息节选）" + message.content.slice(-600) };
    }
    if (index < current && message.role === "assistant") {
      return { ...message, content: message.content.map(part => part.type === "text" && part.text.length > 1200
        ? {...part, text: part.text.slice(0,1200) + "…（旧回复节选）"} : part) };
    }
    return message;
  });
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
  const { route } = o;
  const dispatched = new Set<string>();
  const protectedCalls = new Set<string>();
  const permitted = new Map<string,string>();
  const queries = new Map<string,{fingerprint:string; repeats:number}>();
  let redirect = false;
  let turns = 0;
  const toolCalls: { name: string; args: unknown }[] = [];
  const tools: RunResult["tools"] = [];
  const log: ToolRecord[] = [];
  // What each tool call was asked, until it answers.
  const asked = new Map<string, unknown>();
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  // What the model said in this run (not the history handed in).
  const said: AssistantMessage[] = [];
  let rewrite = false;
  let compacted = false;
  let stopRetry = false;
  let blocked: string | undefined;
  let incomplete: RunResult["incomplete"];
  const summaryOnly = () => turns >= o.maxTurns - 1 || rewrite;
  const summaryInstruction = () => rewrite
    ? "上次回复被截断。请用更短的完整答复重新交付，保留关键证据及缺项。"
    : "本轮已到操作上限。请只依据已有回执总结实际结果，列出尚未核实的项目。";
  // Whether the message whose tools are running already has text for the user.
  const answered = () => {
    const m = said[said.length - 1];
    return !!m && textOf(m).length > 0;
  };
  const agent: Agent = new Agent({
    initialState: {
      systemPrompt: o.system,
      model: route.model,
      thinkingLevel: o.thinking ?? "off",
      tools: o.tools.map((t) => toAgentTool(t, answered)),
      messages: o.history.flatMap((m, index) => historyMessages(m, route, index)),
    },
    streamFn: (model, context, options) =>
      piStream(route.api, model, context, {
        ...options,
        apiKey: route.apiKey,
        headers: route.headers ? { ...options?.headers, ...route.headers } : options?.headers,
        temperature: temperatureFor(route.route, o.temperature),
        maxTokens: o.maxTokens,
        signal: o.signal ?? options?.signal,
      }),
    // Requests say they come from Loop, with no pi attribution headers.
    identity: { attribution: null, userAgent: { custom: "loop-agent" } },
    transformContext: async messages => compacted ? compactView(messages) : messages,
    toolExecution: "parallel",
    beforeToolCall: async ({ toolCall, args }) => {
      const { id, name } = toolCall;
      if (summaryOnly()) return {block:true,reason:summaryInstruction()};
      const key = operationKey(name, args);
      const denial = protectedCalls.has(key)
        ? { block: true as const, reason: "恢复前已派发过相同操作，本次未执行。请使用已有回执，结果未知时只读核实。" }
        : await o.guard?.before({ id, name, args });
      if (denial) {
        lensResult(id, { status: "blocked", reason: denial.reason }, true);
        return denial;
      }
      if (!o.isReadOnly?.(name)) dispatched.add(key);
      permitted.set(id,key);
    },
    afterToolCall: async ({ toolCall, args, result, isError }) => {
      const {id,name} = toolCall;
      const key = permitted.get(id);
      if (key && o.isReadOnly?.(name)) {
        const previous = queries.get(key);
        const fingerprint = Bun.hash(JSON.stringify(result.content)).toString();
        const repeats = previous?.fingerprint === fingerprint ? previous.repeats + 1 : 1;
        queries.set(key, {fingerprint,repeats});
        if (repeats === 3) redirect = true;
      } else queries.clear();
      const text = result.content.map(c => c.type === "text" ? c.text : "").join("");
      const hook = await o.guard?.after?.({id, name, args, isError, bytes:text.length, output:text.slice(0,4000)});
      if (hook?.feedback) return {content:[...result.content, {type:"text" as const,text:"\n（你设置的 hook 说：" + hook.feedback + "）"}]};
    },
    finishTurn: ({message, toolResults}) => {
      turns++;
      const {input, cacheRead, cacheWrite, output} = message.usage ?? EMPTY;
      if (input + cacheRead + cacheWrite + output > route.model.contextWindow * 0.8) compacted = true;
      if (message.stopReason === "length" && !toolResults.length) {
        if (!rewrite && turns < o.maxTurns) {
          rewrite = true;
          return { action: "continue" };
        }
        incomplete = "length";
      }
      if (turns < o.maxTurns && !incomplete) return;
      if (toolResults.length) incomplete = "turn_limit";
      return { action: "end" };
    },
    // Tools added during the run: into the context of the next request.
    prepareNextTurnWithContext: ({ context }) => {
      if (summaryOnly()) {
        agent.state.tools = [];
        return { context: { ...context, tools: [] }, messages: [{ role: "system", content: summaryInstruction(), timestamp: Date.now() }] };
      }
      const late = (o.lateTools ?? []).splice(0);
      const messages: AgentMessage[] = [];
      if (redirect) {
        messages.push({role:"system",content:"连续三次相同查询未得到新证据。请根据已有结果核对缺项，换一种方法，或如实报告阻碍。",timestamp:Date.now()});
        redirect = false;
      }
      const have = new Set((context.tools ?? []).map((t) => t.name));
      const add = late.filter((t) => !have.has(t.name)).map((t) => toAgentTool(t, answered));
      if (!add.length) return messages.length ? {messages} : undefined;
      agent.state.tools = [...(context.tools ?? []), ...add];
      return { context: { ...context, tools: agent.state.tools }, messages };
    },
  });
  agent.subscribe((ev) => {
    if (ev.type === "message_start" && ev.message.role === "assistant") o.onText?.("", true);
    else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta") o.onText?.(ev.assistantMessageEvent.delta, false);
    else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "thinking_delta") o.onThinking?.(ev.assistantMessageEvent.delta);
    else if (ev.type === "tool_execution_start") {
      toolCalls.push({ name: ev.toolName, args: ev.args });
      asked.set(ev.toolCallId, ev.args);
      o.onToolStart?.(ev.toolCallId,ev.toolName,ev.args);
    } else if (ev.type === "tool_execution_end") {
      lensResult(ev.toolCallId, ev.result?.details ?? ev.result?.content, ev.isError === true);
      o.onToolResult?.(ev.toolName,asked.get(ev.toolCallId),ev.result?.details,ev.isError===true,ev.toolCallId);
      const details = ev.result?.details;
      const unknown = details?.outcomeUnknown === true || details?.timedOut === true;
      const key = permitted.get(ev.toolCallId);
      permitted.delete(ev.toolCallId);
      const outcome = !key ? "not_executed"
        : unknown ? "unknown" : ev.isError ? "failed" : "succeeded";
      if (unknown && key && !o.isReadOnly?.(ev.toolName)) protectedCalls.add(key);
      tools.push({ id: ev.toolCallId, name: ev.toolName, ms: Math.round(ev.durationMs ?? 0), isError: ev.isError === true, outcome });
      log.push(toolRecord(ev.toolName, asked.get(ev.toolCallId), ev.result, ev.isError === true));
      asked.delete(ev.toolCallId);
    }
    else if (ev.type === "message_end" && ev.message.role === "assistant") {
      said.push(ev.message as AssistantMessage);
      const u = (ev.message as AssistantMessage).usage ?? EMPTY;
      if (process.env.LOOP_DEBUG) console.error(`[loop-agent] turn ${said.length}: in ${u.input} cache ${u.cacheRead}/${u.cacheWrite} out ${u.output} stop ${(ev.message as AssistantMessage).stopReason}`);
      // pi counts cache reads and writes apart from input; router.cost wants input to include them.
      usage.inputTokens! += u.input + u.cacheRead + u.cacheWrite;
      usage.cachedTokens! += u.cacheRead;
      usage.outputTokens! += u.output;
    }
  });
  o.signal?.throwIfAborted();
  const abort = () => agent.abort();
  o.signal?.addEventListener("abort", abort, { once: true });
  try {
    // Retry only the failed model request. Pi retains the paired calls/results, including
    // approvals, in the current transcript. No previous tool is dispatched by continue().
    let first = true;
    await withRetry(async () => {
      for (;;) {
        o.signal?.throwIfAborted();
        // A fresh Pi continuation skips prepareNextTurnWithContext on its first request.
        if (summaryOnly()) {
          agent.state.tools = [];
          agent.state.messages.push({role:"system",content:summaryInstruction(),timestamp:Date.now()});
        }
        if (first) await agent.prompt(userMessage(o.prompt));
        else await agent.continue();
        first = false;
        o.signal?.throwIfAborted();
        const response = said.at(-1);
        if (response?.stopReason === "aborted") throw Object.assign(new Error("已取消"), { final: true });
        if (response?.stopReason !== "error") {
          if (!response || incomplete || !o.checkStop) return;
          blocked = await o.checkStop(textOf(response), stopRetry);
          if (!blocked) return;
          if (stopRetry || turns >= o.maxTurns || rewrite) {
            incomplete = "verification";
            return;
          }
          stopRetry = true;
          for (const key of dispatched) protectedCalls.add(key);
          agent.state.messages.push({role:"system", content: "停止检查未通过。请按已有授权补查，无法解决时说明阻碍。检查意见：" + blocked, timestamp:Date.now()});
          continue;
        }
        const error = providerError(response.errorMessage || "模型出错了");
        const history = agent.state.messages.slice(0, -1);
        if (turns >= o.maxTurns || asked.size || !["user", "toolResult", "system"].includes(history.at(-1)?.role ?? "")) {
          throw Object.assign(error, { final: true });
        }
        agent.state.messages = history;
        for (const key of dispatched) protectedCalls.add(key);
        if (isContextOverflow(response) || /context_length_exceeded/i.test(error.message)) {
          if (compacted) throw error;
          compacted = true;
          continue;
        }
        if (temperatureFor(route.route, o.temperature) !== undefined && isTemperatureRejection(error)) {
          learnTemperatureRejected(route.route);
          continue;
        }
        if (agent.state.thinkingLevel !== "off" && o.withoutThinking && isRequestRefused(error)) {
          agent.state.model = o.withoutThinking(error);
          agent.state.thinkingLevel = "off";
          continue;
        }
        throw error;
      }
    }, 3, o.retryBaseMs, o.signal);
  } catch (error) {
    if (!log.length || o.signal?.aborted || said.at(-1)?.stopReason !== "error") throw error;
    incomplete = "provider";
  } finally {
    o.signal?.removeEventListener("abort", abort);
  }
  const last = said[said.length - 1];
  let text = last ? textOf(last) : "";
  if (incomplete === "length") text = "回复超过长度上限，尚未得到完整结果。";
  if (incomplete === "turn_limit") text = "本轮已到操作上限，尚未核实完整结果。";
  if (incomplete === "verification") text = "结果核验未通过：" + blocked;
  if (incomplete === "provider") {
    const succeeded = tools.filter(t => t.outcome === "succeeded").length;
    text = "模型请求中断，尚未核实完整结果。已保留 " + log.length + " 条工具记录，其中 " + succeeded + " 条收到成功回执。";
    if (tools.some(t => t.outcome === "unknown")) text += "部分操作的结果未知，请先核对再继续。";
  }
  return { text, toolCalls, tools, log, usage, turns, incomplete };
}
