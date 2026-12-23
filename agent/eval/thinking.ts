/**
 * What does each gateway do when asked to think? Sends one tiny request per (model, way of asking)
 * straight over HTTP — only SSE decoding uses the SDK — and says whether it was accepted and whether thinking
 * came back. Uses the providers in ~/.loop/settings.json:  cd agent && bun eval/thinking.ts
 * Costs a few fen. Extra models:  bun eval/thinking.ts loop:claude-opus-5-5:anthropic
 */
import { parseJsonEventStream } from "ai";
import { z } from "zod";
import { Router } from "../models/router";

const Q = "9.11 和 9.9 哪个大？只回答一个数。";
type Probe = { label: string; body: Record<string, unknown> };

const anthropicProbes: Probe[] = [
  { label: "不提思考", body: {} },
  { label: "adaptive", body: { thinking: { type: "adaptive", display: "summarized" } } },
  { label: "enabled 预算 1024", body: { thinking: { type: "enabled", budget_tokens: 1024 } } },
];
const openaiProbes: Probe[] = [
  { label: "不提思考", body: {} },
  { label: "reasoning_effort=medium", body: { reasoning_effort: "medium" } },
  { label: "thinking enabled (deepseek)", body: { thinking: { type: "enabled" } } },
  { label: "enable_thinking (qwen)", body: { enable_thinking: true } },
];

const targets: { provider: string; model: string; protocol: "openai" | "anthropic" }[] = [
  { provider: "loop", model: "claude-haiku-5-5", protocol: "anthropic" },
  { provider: "loop", model: "claude-sonnet-5-5", protocol: "anthropic" },
  { provider: "loop", model: "deepseek-v4.1-flash-1017", protocol: "openai" },
  { provider: "myco", model: "uhub-muse-lite", protocol: "openai" },
  ...process.argv.slice(2).map((a) => {
    const [provider, model, protocol] = a.split(":");
    return { provider, model, protocol: (protocol ?? "openai") as "openai" | "anthropic" };
  }),
];

async function probe(t: (typeof targets)[number], p: Probe): Promise<string> {
  // The providers (addresses, keys, headers) as in the settings file; the model as asked.
  const r = new Router(() => {
    const s = (new Router() as any).src();
    return { providers: s.providers, models: { chat: { provider: t.provider, model: t.model, protocol: t.protocol } }, harness: s.harness };
  });
  const c = r.connection("chat");
  const base = (c.baseURL ?? "").replace(/\/+$/, "");
  let url: string;
  const headers: Record<string, string> = { "content-type": "application/json", ...(c.headers ?? {}) };
  const body = { model: t.model, max_tokens: 3000, messages: [{ role: "user", content: Q }], ...p.body, stream: true };
  if (t.protocol === "anthropic") {
    url = `${base.replace(/\/v1$/, "")}/v1/messages`;
    if (c.auth === "bearer") headers.authorization = `Bearer ${c.apiKey}`;
    else headers["x-api-key"] = c.apiKey ?? "";
    headers["anthropic-version"] = "2023-06-01";
  } else {
    url = `${base}/chat/completions`;
    headers.authorization = `Bearer ${c.apiKey}`;
  }
  const t0 = Date.now();
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) return `✗ ${res.status} ${(await res.text()).replace(/\s+/g, " ").slice(0, 150)}`;
  if (!res.body) throw new Error("没有收到模型响应流");
  const report = await readProbe(res.body, t.protocol);
  return `✓ ${Date.now() - t0}ms ${report}`;
}

/** 探针需要观察各网关的原始字段，不能用 SDK 归一化后的模型结果。 */
export async function readProbe(stream: ReadableStream<Uint8Array>, protocol: "anthropic" | "openai") {
  const kinds: string[] = [];
  let field = "", th = "", ans = "";
  let out: number | undefined, reasoning: number | undefined;
  let finished = false;
  for await (const chunk of parseJsonEventStream({ stream, schema: z.record(z.string(), z.any()) })) {
    if (!chunk.success) throw chunk.error;
    const event = chunk.value;
    if (event.error) throw new Error(event.error.message ?? "模型流报错");
    if (protocol === "anthropic") {
      if (event.type === "content_block_start") kinds.push(event.content_block.type);
      const block = event.content_block ?? event.delta;
      th += block?.thinking ?? "";
      ans += block?.text ?? "";
      out = event.usage?.output_tokens ?? out;
      if (event.type === "message_stop") finished = true;
    } else {
      const choice = event.choices?.[0];
      const delta = choice?.delta ?? {};
      field ||= ["reasoning_content", "reasoning", "reasoning_text"].find(f => typeof delta[f] === "string" && delta[f]) ?? "";
      if (field) th += delta[field] ?? "";
      ans += delta.content ?? "";
      out = event.usage?.completion_tokens ?? out;
      reasoning = event.usage?.completion_tokens_details?.reasoning_tokens ?? reasoning;
      if (choice?.finish_reason) finished = true;
    }
  }
  if (!finished) throw new Error("模型流未正常结束");
  const details = protocol === "anthropic" ? `blocks=[${kinds}] thinking` : field;
  return `${details ? `${details}=${th.length}字 ${JSON.stringify(th.slice(0, 40))}` : "无思考字段"} 答=${JSON.stringify(ans.slice(0, 20))} out=${out ?? "未知"}${reasoning ? ` (其中思考 ${reasoning})` : ""}`;
}

if (import.meta.main) for (const t of targets) {
  console.log(`\n== ${t.provider} · ${t.model} · ${t.protocol}`);
  for (const p of t.protocol === "anthropic" ? anthropicProbes : openaiProbes) {
    try {
      console.log(`  ${p.label.padEnd(28)} ${await probe(t, p)}`);
    } catch (e) {
      console.log(`  ${p.label.padEnd(28)} ✗ ${(e as Error).message.slice(0, 150)}`);
    }
  }
}
