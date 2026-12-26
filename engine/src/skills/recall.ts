import type { SkillManager, SkillView } from "./manager.ts";

/**
 * 技能说明层召回（P3）：把技能库里可用的技能说明整理成规划提示词的一段背景。
 * 只取说明层（name / description / notes），不含步骤；步骤由 SkillPlanner 执行，模型不能直接调用技能步骤。
 * 归档与陈旧技能不注入；优先生效（active）技能，其次候选（candidate）。
 */

export const DEFAULT_SKILL_RECALL_LIMIT = 6;
export const DEFAULT_SKILL_RECALL_CHARS = 1200;

function stateRank(s: SkillView): number {
  if (s.usage.state === "active") return 0;
  if (s.usage.state === "candidate") return 1;
  if (s.usage.state === "stale") return 2;
  return 3;
}

export function buildSkillBlock(
  manager: SkillManager,
  opts: { app?: string | null; limit?: number; maxChars?: number; include?: (skill: SkillView) => boolean } = {},
): { block: string; count: number; refs: Array<{ skill_id: string; version: string }> } {
  const limit = opts.limit ?? DEFAULT_SKILL_RECALL_LIMIT;
  const maxChars = opts.maxChars ?? DEFAULT_SKILL_RECALL_CHARS;
  const candidates = manager
    .list()
    .filter((s) => s.usage.state !== "archived" && s.usage.state !== "stale")
    .filter((s) => !opts.app || s.content.app === null || s.content.app === opts.app)
    .filter((s) => !opts.include || opts.include(s))
    .sort((a, b) => stateRank(a) - stateRank(b) || b.updatedAt - a.updatedAt);

  const lines: string[] = [];
  const refs: Array<{ skill_id: string; version: string }> = [];
  let used = 0;
  let count = 0;
  for (const s of candidates) {
    if (count >= limit) break;
    const notes = s.content.notes.replace(/\s+/g, " ").trim();
    const line = `- ${s.content.name}（${s.id}，${s.usage.state}）：${s.content.description}${notes ? `；要点：${notes}` : ""}`;
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const clipped = line.length > remaining ? `${line.slice(0, Math.max(0, remaining - 1))}…` : line;
    lines.push(clipped);
    refs.push({ skill_id: s.id, version: s.version });
    used += clipped.length + 1;
    count++;
    if (clipped.length < line.length) break;
  }
  return { block: lines.join("\n"), count, refs };
}
