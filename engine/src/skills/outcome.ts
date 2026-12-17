import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import type { SkillManager } from "./manager.ts";

/**
 * 技能使用结果回写（P3）：一次运行结束后，按轨迹里 `ActionRequested.via_skill` 找出这次用过的技能，
 * 给每个技能记一次使用结果（成功让 candidate/stale 回到 active）。中止的运行不算在技能头上。
 */
export function skillsUsedIn(events: readonly AnyTrajectoryEvent[]): Array<{ id: string; version: string }> {
  const seen = new Map<string, string>();
  for (const e of events) {
    if (e.type !== "ActionRequested" || !e.payload.via_skill) continue;
    const { skill_id, version } = e.payload.via_skill;
    if (!seen.has(skill_id)) seen.set(skill_id, version);
  }
  return [...seen].map(([id, version]) => ({ id, version }));
}

export function recordSkillOutcomes(
  manager: SkillManager,
  events: readonly AnyTrajectoryEvent[],
  outcome: string,
  now: number,
): Array<{ id: string; ok: boolean; state?: string; error?: string }> {
  if (outcome === "aborted") return [];
  const ok = outcome === "success";
  return skillsUsedIn(events).map((u) => {
    const r = manager.recordOutcome(u.id, { ok, at: now });
    return { id: u.id, ok, ...(r.state ? { state: r.state } : {}), ...(r.error ? { error: r.error } : {}) };
  });
}
