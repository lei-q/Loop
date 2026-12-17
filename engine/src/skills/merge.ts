import type { ModelRequest, ModelResponse, ModelRole } from "../models/client.ts";
import { firstJsonObject } from "../models/json.ts";
import type { SkillManager, SkillView } from "./manager.ts";

/**
 * curator 的 LLM 合并 pass（P3）：低频模型看一遍技能库，提出「重复技能合并」「描述重写」的建议。
 * 先只做报告模式：只返回建议、不落库、不改技能（写入留给以后开启）。
 * 只处理系统自建的技能（agent / curator）且非置顶；模型给出的 id 必须真实存在，否则丢弃。
 */

export interface MergeModel {
  call(role: ModelRole, req: ModelRequest): Promise<ModelResponse>;
}

export interface MergeSuggestion {
  kind: "merge" | "rewrite";
  /** merge：第一个是保留的技能，其余是要并入的；rewrite：要改写的技能。 */
  ids: string[];
  /** rewrite 建议的新说明 / 新正文。 */
  description?: string;
  notes?: string;
  reason: string;
}

export interface MergeReport {
  at: number;
  dryRun: true;
  ran: boolean;
  model?: string;
  cost: number;
  suggestions: MergeSuggestion[];
  error?: string;
}

export const MERGE_SYSTEM_PROMPT = `你是手机操作系统的「技能库整理」模块。下面是一份技能清单（系统自己积累的做事经验）。
请找出重复或高度重叠的技能，以及描述或正文明显过时、写错的技能，给出合并与改写建议。

规则：
1. 只能引用清单里存在的技能 id；不要编造。
2. merge：把重复的并入一个保留的技能（keep 排第一，其余是 absorbed）；只合并确实在做同一件事的技能。
3. rewrite：只给新的 description（不超过 200 字）或 notes（正文，可精简/补充坑点）；没把握的字段不要填。
4. 没有需要改的就返回空数组。
5. 只输出一个 JSON 对象，不要输出其他文字：
{"merges":[{"keep":"id","absorbed":["id"],"reason":"..."}],"rewrites":[{"id":"id","description":"...","notes":"...","reason":"..."}]}`;

function eligible(s: SkillView): boolean {
  return !s.pinned && (s.createdBy === "agent" || s.createdBy === "curator");
}

function skillLines(skills: readonly SkillView[]): string {
  return skills
    .map((s) => {
      const notes = s.content.notes.replace(/\s+/g, " ").trim();
      const clipped = notes.length > 160 ? `${notes.slice(0, 160)}…` : notes;
      return `- ${s.id}（${s.usage.state}，用过 ${s.usage.useCount} 次）：${s.content.name}｜${s.content.description}${clipped ? `｜正文：${clipped}` : ""}`;
    })
    .join("\n");
}

export function parseMerge(text: string): { merges: Array<{ keep: string; absorbed: string[]; reason: string }>; rewrites: Array<{ id: string; description?: string; notes?: string; reason: string }> } | string {
  const obj = firstJsonObject(text);
  if (obj === null) return "没有找到 JSON 对象";
  let raw: unknown;
  try {
    raw = JSON.parse(obj);
  } catch {
    return "JSON 格式不合法";
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "输出不是对象";
  const o = raw as Record<string, unknown>;
  const merges: Array<{ keep: string; absorbed: string[]; reason: string }> = [];
  const rewrites: Array<{ id: string; description?: string; notes?: string; reason: string }> = [];
  for (const m of Array.isArray(o["merges"]) ? o["merges"] : []) {
    if (typeof m !== "object" || m === null) continue;
    const x = m as Record<string, unknown>;
    const keep = typeof x["keep"] === "string" ? x["keep"].trim() : "";
    const absorbed = Array.isArray(x["absorbed"]) ? x["absorbed"].filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : [];
    if (!keep || absorbed.length === 0) continue;
    merges.push({ keep, absorbed, reason: typeof x["reason"] === "string" ? x["reason"].trim() : "" });
  }
  for (const r of Array.isArray(o["rewrites"]) ? o["rewrites"] : []) {
    if (typeof r !== "object" || r === null) continue;
    const x = r as Record<string, unknown>;
    const id = typeof x["id"] === "string" ? x["id"].trim() : "";
    if (!id) continue;
    const description = typeof x["description"] === "string" && x["description"].trim() ? x["description"].trim().slice(0, 200) : undefined;
    const notes = typeof x["notes"] === "string" && x["notes"].trim() ? x["notes"].trim().slice(0, 2000) : undefined;
    if (!description && !notes) continue;
    rewrites.push({ id, ...(description ? { description } : {}), ...(notes ? { notes } : {}), reason: typeof x["reason"] === "string" ? x["reason"].trim() : "" });
  }
  return { merges, rewrites };
}

/** 跑一次合并建议 pass（只读，不改技能库）。模型失败或输出解析失败返回 error，不抛异常。 */
export async function reviewSkillMerges(manager: SkillManager, opts: { model: MergeModel; now: number }): Promise<MergeReport> {
  const all = manager.list();
  const pool = all.filter(eligible);
  const base: MergeReport = { at: opts.now, dryRun: true, ran: false, cost: 0, suggestions: [] };
  if (pool.length < 2) return base;
  let res: ModelResponse;
  try {
    res = await opts.model.call("learning", {
      system: MERGE_SYSTEM_PROMPT,
      parts: [{ type: "text", text: `技能清单（共 ${pool.length} 条）：\n${skillLines(pool)}` }],
    });
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
  if (!res.ok) return { ...base, model: res.model, cost: res.cost, error: res.error ?? "模型调用失败" };
  const parsed = parseMerge(res.text);
  if (typeof parsed === "string") return { ...base, model: res.model, cost: res.cost, error: parsed };

  const byId = new Map(pool.map((s) => [s.id, s]));
  const suggestions: MergeSuggestion[] = [];
  for (const m of parsed.merges) {
    if (!byId.has(m.keep)) continue;
    const absorbed = m.absorbed.filter((id) => id !== m.keep && byId.has(id));
    if (absorbed.length === 0) continue;
    suggestions.push({ kind: "merge", ids: [m.keep, ...absorbed], reason: m.reason });
  }
  for (const r of parsed.rewrites) {
    if (!byId.has(r.id)) continue;
    suggestions.push({ kind: "rewrite", ids: [r.id], ...(r.description ? { description: r.description } : {}), ...(r.notes ? { notes: r.notes } : {}), reason: r.reason });
  }
  return { at: opts.now, dryRun: true, ran: true, model: res.model, cost: res.cost, suggestions };
}
