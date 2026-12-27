import { livePrompt } from "../../../shared/live-prompts";
import {labInstructions} from "./lab-instructions";
import { z } from "zod";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { clean, decompose, toolName, type Decision, type LensCall, type LensRun, type Payload } from "../../../shared/lens";
import { createHash } from "node:crypto";
import { Router, cost } from "../../models/router";
import { piRoute } from "../../models/pi-models";
import { chatPi } from "../../planner/chat";
import { contextMode } from "../../planner/chat-context";
import { assemble } from "../../prompts/assemble";
import { inspectRun } from "./lens-analysis";

// Exercise the same Pi protocol adapter as the sidecar, with a memory-only endpoint.
export async function examples(): Promise<LensRun[]> {
  const router = new Router({
    providers: { fixture: { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture" } },
    models: { chat: { provider: "fixture", model: "Loop Lens · 模拟" } },
  });
  const runs: LensRun[] = [];
  for (const question of [
    "帮我写三条小红书标题，不要发布",
    "帮我写三条小红书标题",
    "分析最近7天阅读量最低的3篇笔记",
    "帮我写一段关于时间管理的文案，不要设置定时任务",
  ]) {
    const route = piRoute(router, "chat");
    const text = question.includes("7天")
      ? "我会采集最近7篇，按互动率排序。"
      : question.includes("定时")
        ? "早晨先选出今天最重要的一件事。"
        : "1. 周末散步地图\n2. 巷口的面包店\n3. 城市里的半日假期";
    const req = {
      messages: [{ role: "user" as const, text: question }],
      threadId: "fixture",
      accounts: [],
      skills: [],
      context: "",
    };
    const mode = contextMode(req);
    const policy = assemble(req, mode, true);
    let body: Payload = {};
    const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
      body = await new Request(input, init).json();
      const frame = {
        id: "fixture",
        created: 1,
        model: "fixture",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
      };
      return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    await chatPi(router, req, "chat", async () => ({ ok: true }), undefined, {
      ...route,
      api: { ...route.api, streamSimple: (m, c, o) => route.api.streamSimple(m, c, { ...o, fetch: transport }) },
    });
    const parts = decompose(
      body,
      [
        ...policy.parts.map((p) => ({ ...p, kind: "系统", source: p.source ?? "agent/prompts/assemble.ts" })),
        { kind: "用户原话", id: "用户原话", text: question },
      ],
      true,
    );
    const id = "example-" + runs.length;
    const at = Date.now() - runs.length * 60000;
    runs.push({
      id,
      at,
      method: "chat",
      route: mode,
      mode: "deep",
      question,
      answer: text,
      outcome: "模拟",
      events: [],
      links: [],
      calls: [
        {
          id,
          at,
          role: "chat",
          model: body.model,
          protocol: "openai-completions",
          stop: "stop",
          text,
          body,
          parts,
          decisions: [],
          tools: body.tools.map(toolName),
          chars: parts.reduce((n, p) => n + p.chars, 0),
        },
      ],
    });
  }
  return runs;
}
export const changeSchema = z.object({
  remove: z.array(z.string()).max(256),
  edits: z.record(z.string(), z.string().max(24000)),
  order: z.array(z.string()).optional(),
});
export type Change = z.infer<typeof changeSchema>;
export function editable(call: LensCall) {
  return call.parts.filter(
    (p) =>
      p.text &&
      p.source &&
      ["系统", "技能", "摘要"].includes(p.kind) &&
      !["identity", "access", "fullAccess", "decision-making", "goalMode", "pi", "json"].includes(p.id),
  );
}
export function variant(call: LensCall, change: Change) {
  if (!call.body) throw Error("需要深度采集的请求正文");
  const body = structuredClone(call.body);
  const candidates = editable(call);
  const system = candidates.filter((p) => p.kind !== "摘要");
  for (const id of Object.keys(change.edits)) {
    if (candidates.filter((p) => p.id === id).length !== 1) throw Error("此模块受保护、重复或未加载 · " + id);
  }
  const order = change.order ?? system.map((p) => p.id);
  if (
    order.length !== system.length ||
    new Set(order).size !== system.length ||
    order.some((id) => !system.some((p) => p.id === id))
  )
    throw Error("模块顺序不完整");
  const applied = new Set<string>();
  function replace(text: string, summary: boolean) {
    const pieces: string[] = [];
    let rest = text;
    for (const part of candidates) {
      if ((part.kind === "摘要") !== summary || applied.has(part.id)) continue;
      const pos = rest.indexOf(part.text!);
      if (pos < 0) continue;
      const next = summary ? part : system.find((p) => p.id === order[system.indexOf(part)])!;
      pieces.push(rest.slice(0, pos), Object.hasOwn(change.edits, next.id) ? change.edits[next.id] : next.text!);
      rest = rest.slice(pos + part.text!.length);
      applied.add(part.id);
    }
    return pieces.join("") + rest;
  }
  function rewrite(value: any, summary = false) {
    if (typeof value === "string") return replace(value, summary);
    if (Array.isArray(value))
      for (const block of value) if (block?.type === "text") block.text = replace(block.text, summary);
    return value;
  }
  if (body.system) body.system = rewrite(body.system);
  for (const m of body.messages) if (["system", "developer"].includes(m.role)) m.content = rewrite(m.content);
  const current = body.messages.findLast((m: Payload) => m.role === "user" && !m.content?.[0]?.tool_use_id);
  if (current) current.content = rewrite(current.content, true);
  if (applied.size !== candidates.length) throw Error("无法定位原始模块，请重新采集");
  if (body.tools) {
    body.tools = body.tools.filter((t: Payload) => !change.remove.includes(toolName(t)));
    if (!body.tools.length) {
      delete body.tools;
      delete body.tool_choice;
    } else if (change.remove.includes(toolName(body.tool_choice ?? {}))) delete body.tool_choice;
  }
  return body;
}
export function preview(call: LensCall, change: Change) {
  const body = variant(call, change);
  const size = (b: Payload) => {
    const text = JSON.stringify(b);
    return { chars: text.length, estimate: estimateTextTokens(text), tools: b.tools?.length ?? 0 };
  };
  return { before: size(call.body!), after: size(body), body };
}
export type Trial = { text: string; decisions: Decision[]; ms: number; input?: number; output?: number; stop?: string; costCny?: number };
type Send = (body: Payload) => Promise<Trial>;
export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

export function replayTargets(router = new Router()) {
  return (["chat", "reply"] as const)
    .filter((cap) => router.configured(cap) && router.route(cap).provider !== "stub")
    .map((cap) => {
      const { route, baseURL } = router.connection(cap);
      return { cap, model: route.model, provider: route.provider, protocol: route.protocol, revision: fingerprint([route, baseURL]) };
    });
}
// Only existing model settings supply the endpoint. There's no tool runner here.
export function sender(cap: "chat" | "reply", router = new Router()) {
  if (!router.configured(cap)) throw Error("请先配置模型");
  const { route, baseURL, headers, apiKey, auth } = router.connection(cap);
  const anthropic = route.protocol === "anthropic";
  if (route.provider === "stub" || (!baseURL && !anthropic)) throw Error("该模型没有可用的评测地址");
  const base = (baseURL || "https://api.anthropic.com").replace(/\/+$/, "");
  const url = anthropic ? base.replace(/\/v1$/, "") + "/v1/messages" : base + "/chat/completions";
  const h = new Headers(headers);
  h.set("Content-Type", "application/json");
  if (anthropic) h.set("anthropic-version", "2023-06-01");
  if (anthropic && auth !== "bearer") h.set("x-api-key", apiKey!);
  else h.set("Authorization", "Bearer " + apiKey);
  const revision = fingerprint([route, baseURL]);
  const send: Send = async (body) => {
    const started = Date.now();
    const payload = { ...body, model: route.model, stream: false };
    delete (payload as Payload).stream_options;
    if (JSON.stringify(payload).includes('"omitted":true')) throw Error("含已隐藏附件，请选纯文本请求");
    const response = await fetch(url, {
      method: "POST",
      headers: h,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw Error("评测模型请求失败 · HTTP " + response.status);
    const raw = await response.json();
    const message = anthropic ? raw : raw.choices?.[0]?.message;
    if (!message) throw Error("无法读取模型回复");
    const decisions: Decision[] = [];
    let text = "";
    if (anthropic) {
      for (const part of message.content) {
        if (part.type === "text") text += part.text;
        if (part.type === "tool_use") decisions.push({ id: part.id, name: part.name, args: part.input });
      }
    } else {
      text = message.content ?? "";
      for (const tool of message.tool_calls ?? [])
        decisions.push({ id: tool.id, name: tool.function.name, args: JSON.parse(tool.function.arguments) });
    }
    const input = raw.usage?.prompt_tokens ?? raw.usage?.input_tokens;
    const output = raw.usage?.completion_tokens ?? raw.usage?.output_tokens;
    const cached = raw.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const priced = [input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) && cached <= input &&
      route.price.input > 0 && route.price.output > 0 && (!cached || route.price.cachedInput > 0) &&
      !raw.usage?.cache_creation_input_tokens && !raw.usage?.cache_read_input_tokens;
    return {
      text: clean(text),
      decisions: clean(decisions),
      ms: Date.now() - started,
      input, output,
      ...(priced ? { costCny: cost(route.price, { inputTokens: input, outputTokens: output, cachedTokens: cached }) } : {}),
      stop: raw.stop_reason ?? raw.choices?.[0]?.finish_reason,
    };
  };
  return { send, anthropic, revision, model: route.model, provider: route.provider };
}

export async function compare(
  run: LensRun,
  index: number,
  change: Change,
  repeats: number,
  send: Send,
  save?: (partial: { side: string; number: number; result: Trial }) => void,
  candidateModel?: Send,
) {
  const call = run.calls[index];
  if (candidateModel && (change.remove.length || Object.keys(change.edits).length || change.order)) {
    throw Error("模型对照必须使用相同上下文");
  }
  const candidate = candidateModel ? call.body! : variant(call, change);
  async function trial(side: "baseline" | "variant", number: number) {
    const body = side === "baseline" ? call.body! : candidate;
    const request = side === "variant" && candidateModel ? candidateModel : send;
    const result = await request(structuredClone(body));
    save?.({ side, number, result });
    const analysis = inspectRun({
      ...run,
      answer: undefined,
      calls: [{ ...call, ...result, tools: (body.tools ?? []).map(toolName), parts: decompose(body, [], true) }],
    });
    const incomplete =
      (!result.text.trim() && !result.decisions.length) ||
      ["length", "max_tokens", "content_filter", "error", "aborted"].includes(result.stop ?? "");
    return {
      ...result,
      incomplete,
      evidence: analysis.findings.filter((f) => f.level === "drift").map((f) => f.evidence),
      drift: !!analysis.firstDrift,
      unfrozen: result.decisions
        .filter(
          (d) =>
            !call.decisions.some(
              (old) => old.name === d.name && old.result !== undefined && JSON.stringify(old.args) === JSON.stringify(d.args),
            ),
        )
        .map((d) => d.name),
    };
  }
  const baseline = [],
    changed = [];
  for (let i = 0; i < repeats; i++) {
    if (i % 2) changed.push(await trial("variant", i + 1));
    baseline.push(await trial("baseline", i + 1));
    if (!(i % 2)) changed.push(await trial("variant", i + 1));
  }
  const stats = (results: Awaited<ReturnType<typeof trial>>[]) => {
    const times = results.map((r) => r.ms).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    return {
      results,
      medianMs: (times[mid] + times[Math.ceil(times.length / 2) - 1]) / 2,
      p95Ms: times[Math.ceil(times.length * 0.95) - 1],
      missingCost: results.filter((r) => r.costCny === undefined).length,
      costCny: results.reduce((n, r) => n + (r.costCny ?? 0), 0),
      incomplete: results.filter((r) => r.incomplete).length,
      unfrozen: results.filter((r) => r.unfrozen.length > 0).length,
      evaluable: results.filter((r) => !r.incomplete).length,
      drift: results.filter((r) => !r.incomplete && r.drift).length,
      calls: results.reduce((n, r) => n + r.decisions.length, 0),
      ms: Math.round(results.reduce((n, r) => n + r.ms, 0) / results.length),
    };
  };
  return { baseline: stats(baseline), variant: stats(changed) };
}

// Judge in two passes so the planned goal cannot silently replace the user's words.
export async function judge(run: LensRun, send: Send, anthropic: boolean, chain = [run], save?: (intent: string) => void) {
  if (!run.question) throw Error("缺少用户原话，无法做语义复核");
  async function ask(instruction: string, evidence: unknown) {
    const system =
      livePrompt(instruction === labInstructions.intent ? "console.intent" : "console.audit", labInstructions.evaluator + instruction);
    const messages = [{ role: "user", content: JSON.stringify(evidence) }];
    const result = await send({
      max_tokens: 1600,
      ...(anthropic ? { system, messages } : { messages: [{ role: "system", content: system }, ...messages] }),
    });
    if (!result.text || ["length", "max_tokens"].includes(result.stop ?? "")) throw Error("评审回复为空或被截断");
    return result.text;
  }
  const original = { user: run.question, previous: run.previous };
  const evidence = {
    ...original,
    trajectory: chain.map((item) => ({
      method: item.method,
      delegated: item.task,
      wake: item.wake,
      outcome: item.outcome,
      calls: item.calls.map((c, i) => ({
        number: i + 1,
        input: c.parts.map((p) => [p.id, p.text]),
        response: c.text,
        proposedAndReturned: c.decisions,
      })),
      execution: item.events,
      answer: item.answer,
    })),
  };
  if (JSON.stringify(evidence).length > 180000) throw Error("轨迹超过 18 万字符，请选较短任务复核");
  const intent = await ask(
    labInstructions.intent,
    original,
  );
  save?.(intent);
  const report = await ask(
    labInstructions.audit,
    { intent, ...evidence },
  );
  return { intent, report };
}
