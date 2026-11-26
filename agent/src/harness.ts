/**
 * The general agent loop, on pi-agent-core: real multi-turn messages, tool calls, streamed text.
 * Everything else in agent/ uses it only through `runAgent` (pi moves fast; when its API
 * changes, this is the file to change).
 *
 * Tools are described with zod (like the rest of agent/) and handed to pi as JSON Schema.
 */
import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent, Usage as PiUsage } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { PiRoute } from "./pi-models";
import type { Usage } from "./router";

export interface HarnessMessage {
  role: "user" | "assistant";
  text: string;
  images?: { data: string; mimeType: string }[];
}

export interface HarnessTool {
  name: string;
  description: string;
  schema: z.ZodType;
  execute: (args: any) => Promise<unknown>;
  /**
   * Only bookkeeping (a button, a title): when the message calling it already says the answer,
   * the run ends there instead of asking the model again (a whole extra request).
   */
  final?: boolean;
}

export interface RunOptions {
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
  signal?: AbortSignal;
}

export interface RunResult {
  /** The last thing the model said to the user. */
  text: string;
  toolCalls: { name: string; args: unknown }[];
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
    parameters: jsonSchema(t.schema) as any,
    executionMode: "sequential",
    execute: async (_id, params) => {
      const out = await t.execute(params);
      return { content: [{ type: "text", text: JSON.stringify(out ?? null) }], details: out as any, terminate: !!t.final && answered() };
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

const textOf = (m: AssistantMessage) =>
  m.content.filter((c): c is TextContent => c.type === "text").map((c) => c.text).join("").trim();

/** A provider error as an Error the retry logic understands (status in the message). */
function providerError(message: string): Error {
  const e: any = new Error(message);
  const status = message.match(/\b(429|5\d\d)\b/);
  if (status) e.statusCode = Number(status[1]);
  return e;
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
  const { route } = o;
  let turns = 0;
  const toolCalls: { name: string; args: unknown }[] = [];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  // What the model said in this run (not the history handed in).
  const said: AssistantMessage[] = [];
  // Whether the message whose tools are running already has text for the user.
  const answered = () => {
    const m = said[said.length - 1];
    return !!m && textOf(m).length > 0;
  };
  const agent = new Agent({
    initialState: {
      systemPrompt: o.system,
      model: route.model,
      thinkingLevel: "off",
      tools: o.tools.map((t) => toAgentTool(t, answered)),
      messages: o.history.map((m) => (m.role === "user" ? userMessage(m) : assistantMessage(m, route))),
    },
    streamFn: (model, context, options) =>
      route.api.streamSimple(model, context, {
        ...options,
        apiKey: route.apiKey,
        headers: route.headers ? { ...options?.headers, ...route.headers } : options?.headers,
        temperature: o.temperature,
        maxTokens: o.maxTokens,
        signal: o.signal ?? options?.signal,
      }),
    // Requests say they come from Loop, with no pi attribution headers.
    identity: { attribution: null, userAgent: { custom: "loop-agent" } },
    toolExecution: "sequential",
    finishTurn: () => (++turns >= o.maxTurns ? { action: "end" } : undefined),
    // Tools added during the run: into the context of the next request.
    prepareNextTurnWithContext: ({ context }) => {
      const late = (o.lateTools ?? []).splice(0);
      const have = new Set((context.tools ?? []).map((t) => t.name));
      const add = late.filter((t) => !have.has(t.name)).map((t) => toAgentTool(t, answered));
      return add.length ? { context: { ...context, tools: [...(context.tools ?? []), ...add] } } : undefined;
    },
  });
  agent.subscribe((ev) => {
    if (ev.type === "message_start" && ev.message.role === "assistant") o.onText?.("", true);
    else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta") o.onText?.(ev.assistantMessageEvent.delta, false);
    else if (ev.type === "tool_execution_start") toolCalls.push({ name: ev.toolName, args: ev.args });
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
  if (o.signal) o.signal.addEventListener("abort", () => agent.abort(), { once: true });
  await agent.prompt(userMessage(o.prompt));
  const last = said[said.length - 1];
  if (last?.stopReason === "error" || last?.stopReason === "aborted") {
    throw providerError(last.errorMessage || (last.stopReason === "aborted" ? "已取消" : "模型出错了"));
  }
  // The answer: the last assistant message that said something (the final one may be only a tool call).
  const text = [...said].reverse().map(textOf).find((t) => t.length > 0) ?? "";
  return { text, toolCalls, usage, turns };
}
