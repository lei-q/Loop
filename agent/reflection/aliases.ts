import { livePrompt } from "../../shared/live-prompts";
import { ALIASES_SYSTEM } from "../prompts/reflection";
export { ALIASES_SYSTEM };
/**
 * 给记忆补「别人会怎么问到它」：Loop 做事前用一句话（要办的事、用户的话、评论）去找相关的记忆，
 * 靠字面匹配；记忆里写「喜茶」，办事时说「点奶茶」就找不到。这里让模型给每条记忆写几个另一种说法，
 * Loop 存在记忆的 meta.aliases 里，检索时和原文一起算。（整理记忆 dream.rs 每晚给还没有的补。）
 */
import { Output } from "ai";
import { streamJson } from "../models/model-stream";
import { type Cap, type Router, cost } from "../models/router";

export interface AliasesRequest {
  memories: { id: string; scope: string; subject?: string | null; kind: string; text: string }[];
}

export function buildAliasesPrompt(r: AliasesRequest): string {
  return r.memories
    .map((m) => `- ${m.id} scope=${m.scope}${m.subject ? `[${m.subject}]` : ""} kind=${m.kind}：${m.text}`)
    .join("\n");
}

/** The model's answer, read leniently: an entry for a memory that was not asked about, or without a list, is dropped; each list is cut to 3 short phrases. */
export function parseAliases(text: string, ids: string[]): { id: string; aliases: string[] }[] {
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error(`model did not return JSON: ${text.slice(0, 120)}`);
  const raw = JSON.parse(text.slice(s, e + 1));
  const out: { id: string; aliases: string[] }[] = [];
  for (const o of Array.isArray(raw.aliases) ? raw.aliases : []) {
    if (!o || typeof o.id !== "string" || !ids.includes(o.id) || !Array.isArray(o.aliases) || out.some((x) => x.id === o.id)) continue;
    const list: string[] = [];
    for (const a of o.aliases) {
      const t = typeof a === "string" ? a.trim() : "";
      if (t && [...t].length <= 20 && !list.includes(t)) list.push(t);
    }
    out.push({ id: o.id, aliases: list.slice(0, 3) });
  }
  return out;
}

export async function aliases(router: Router, req: AliasesRequest) {
  // Same model as the tidy-up: the 每日总结 one; without it, the 对话 or 回复 model.
  const cap: Cap = (["summary", "chat", "reply"] as Cap[]).find((c) => router.configured(c)) ?? "summary";
  if (!router.configured(cap)) throw new Error("补记忆的同义问法用的模型还没配置（设置 → 用哪个模型）");
  const { model, route } = router.model(cap);
  const res = await streamJson({
    model,
    system: livePrompt("ALIASES_SYSTEM", ALIASES_SYSTEM),
    prompt: buildAliasesPrompt(req),
    ...(route.json === "none" ? {} : { output: Output.json() }),
    temperature: 0.2,
    maxOutputTokens: 4000,
  });
  const usage = { inputTokens: res.usage?.inputTokens, outputTokens: res.usage?.outputTokens, cachedTokens: res.usage?.inputTokenDetails?.cacheReadTokens };
  return { aliases: parseAliases(res.text, req.memories.map((m) => m.id)), costCny: cost(route.price, usage), model: route.model, usage, cap };
}
