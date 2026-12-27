import { livePrompt } from "../../shared/live-prompts";
import { DREAM_SYSTEM } from "../prompts/reflection";
export { DREAM_SYSTEM };
/**
 * 整理记忆 (Loop's「做梦」): read what Loop remembers and what was talked about since the last
 * tidy-up, propose operations. Loop (dream.rs) checks each one: what the user said is never
 * changed without asking them, and every change can be undone.
 */
import { Output } from "ai";
import { streamJson } from "../models/model-stream";
import { z } from "zod";
import { withDefaults } from "../models/lenient";
import { type Cap, type Router, cost } from "../models/router";

export interface DreamMemory {
  id: string;
  scope: string;
  account?: string | null;
  /** scope=app: the package the note is about. */
  subject?: string | null;
  kind: string;
  source: string;
  status: string;
  text: string;
  changed: string;
  hits: number;
  validUntil?: string | null;
}

export interface DreamRequest {
  today: string;
  memories: DreamMemory[];
  conversations: { title: string; when: string; said: string }[];
}

export function buildDreamPrompt(r: DreamRequest): string {
  const mem = r.memories.map((m) =>
    [`- ${m.id}`, `scope=${m.scope}${m.account ? `(${m.account})` : ""}${m.subject ? `[${m.subject}]` : ""}`, `kind=${m.kind}`, `source=${m.source}`, m.status !== "active" ? `status=${m.status}` : "", `changed=${m.changed}`, `hits=${m.hits}`, m.validUntil ? `validUntil=${m.validUntil}` : "", `：${m.text}`]
      .filter(Boolean)
      .join(" "),
  );
  const talks = r.conversations.map((c) => `- 「${c.title}」（${c.when}）：${c.said}`);
  return [`今天：${r.today}`, "", "记忆：", ...(mem.length ? mem : ["（没有）"]), "", "上次整理以来聊过的：", ...(talks.length ? talks : ["（没有）"])].join("\n");
}

const OpSchema = z.object({
  op: z.string(),
  id: z.string().nullable(),
  ids: z.array(z.string()),
  text: z.string().nullable(),
  scope: z.string().nullable(),
  kind: z.string().nullable(),
  validUntil: z.string().nullable(),
  reason: z.string(),
});
export type DreamOp = z.infer<typeof OpSchema>;

/** The model's answer, read leniently: a broken op is dropped, not the whole tidy-up. */
export function parseDream(text: string): { ops: DreamOp[]; note: string } {
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  const raw = JSON.parse(text.slice(s, e + 1));
  const ops: DreamOp[] = [];
  for (const o of Array.isArray(raw.ops) ? raw.ops : []) {
    const p = OpSchema.safeParse(withDefaults({ id: null, ids: [], text: null, scope: null, kind: null, validUntil: null, reason: "" }, o));
    if (p.success && ["merge", "update", "fix_date", "retire", "add"].includes(p.data.op)) ops.push(p.data);
  }
  return { ops, note: typeof raw.note === "string" ? raw.note : "" };
}

export async function dream(router: Router, req: DreamRequest) {
  // The tidy-up uses the 每日总结 model; without one, the 对话 or 回复 model.
  const cap: Cap = (["summary", "chat", "reply"] as Cap[]).find((c) => router.configured(c)) ?? "summary";
  if (!router.configured(cap)) throw new Error("整理记忆用的模型还没配置（设置 → 用哪个模型）");
  const { model, route } = router.model(cap);
  const res = await streamJson({
    model,
    system: livePrompt("DREAM_SYSTEM", DREAM_SYSTEM),
    prompt: buildDreamPrompt(req),
    ...(route.json === "none" ? {} : { output: Output.json() }),
    temperature: 0.2,
    maxOutputTokens: 4000,
  });
  const usage = { inputTokens: res.usage?.inputTokens, outputTokens: res.usage?.outputTokens, cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens };
  const { ops, note } = parseDream(res.text);
  // Rust reads snake-free names: valid_until.
  return { ops: ops.map(({ validUntil, ...o }) => ({ ...o, valid_until: validUntil })), note, costCny: cost(route.price, usage), model: route.model, usage, cap };
}
