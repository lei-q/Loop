/**
 * What does each gateway do when asked to think? Sends one tiny request per (model, way of asking)
 * straight over HTTP — no pi, no AI SDK — and says whether it was accepted and whether thinking
 * came back. Uses the providers in ~/.loop/settings.json:  cd agent && bun eval/thinking.ts
 * Costs a few fen. Extra models:  bun eval/thinking.ts loop:claude-opus-5-5:anthropic
 */
import { Router } from "../src/router";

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
  let body: Record<string, unknown>;
  if (t.protocol === "anthropic") {
    url = `${base.replace(/\/v1$/, "")}/v1/messages`;
    if (c.auth === "bearer") headers.authorization = `Bearer ${c.apiKey}`;
    else headers["x-api-key"] = c.apiKey ?? "";
    headers["anthropic-version"] = "2023-06-01";
    body = { model: t.model, max_tokens: 3000, messages: [{ role: "user", content: Q }], ...p.body };
  } else {
    url = `${base}/chat/completions`;
    headers.authorization = `Bearer ${c.apiKey}`;
    body = { model: t.model, max_tokens: 3000, messages: [{ role: "user", content: Q }], ...p.body };
  }
  const t0 = Date.now();
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const ms = Date.now() - t0;
  const text = await res.text();
  if (!res.ok) return `✗ ${res.status} ${text.replace(/\s+/g, " ").slice(0, 150)}`;
  const j = JSON.parse(text);
  if (t.protocol === "anthropic") {
    const kinds = (j.content ?? []).map((b: any) => b.type);
    const th = (j.content ?? []).filter((b: any) => b.type === "thinking").map((b: any) => b.thinking ?? "").join("");
    const ans = (j.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    return `✓ ${ms}ms blocks=[${kinds}] thinking=${th.length}字 ${JSON.stringify(th.slice(0, 40))} 答=${JSON.stringify(ans.slice(0, 20))} out=${j.usage?.output_tokens}`;
  }
  const m = j.choices?.[0]?.message ?? {};
  const field = ["reasoning_content", "reasoning", "reasoning_text"].find((f) => typeof m[f] === "string" && m[f].length);
  const th = field ? m[field] : "";
  return `✓ ${ms}ms ${field ? `${field}=${th.length}字 ${JSON.stringify(th.slice(0, 40))}` : "无思考字段"} 答=${JSON.stringify(String(m.content ?? "").slice(0, 20))} out=${j.usage?.completion_tokens}${j.usage?.completion_tokens_details?.reasoning_tokens ? ` (其中思考 ${j.usage.completion_tokens_details.reasoning_tokens})` : ""}`;
}

for (const t of targets) {
  console.log(`\n== ${t.provider} · ${t.model} · ${t.protocol}`);
  for (const p of t.protocol === "anthropic" ? anthropicProbes : openaiProbes) {
    try {
      console.log(`  ${p.label.padEnd(28)} ${await probe(t, p)}`);
    } catch (e) {
      console.log(`  ${p.label.padEnd(28)} ✗ ${(e as Error).message.slice(0, 150)}`);
    }
  }
}
