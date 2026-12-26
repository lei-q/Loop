import { inconclusive, failedAfterReplay } from "../trajectory/learning-evidence.ts";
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
  if (outcome === "aborted" || inconclusive(events)) return [];
  const executed = new Set(events.flatMap(e =>
    e.type === "ActionExecuted" && e.payload.ok && e.causation_id ? [e.causation_id] : []));
  return skillsUsedIn(events).map((u) => {
    const skill = manager.get(u.id);
    if (!skill || skill.version !== u.version) return { id: u.id, ok: false, error: "技能已删除或版本变化" };
    const requests = events.filter(e => e.type === "ActionRequested" && e.payload.via_skill?.skill_id === u.id);
    // The model can still finish a task after the skill deviated. Credit only this version's own steps.
    const deviated = events.some((e) => e.type === "Escalated" && e.payload.replay?.kind === "skill" &&
      e.payload.replay.id === u.id && e.payload.replay.version === u.version);
    const complete = !deviated && requests.length === skill.content.steps.length &&
      requests.every((e, index) => e.type === "ActionRequested" && e.payload.via_skill?.version === u.version &&
        e.payload.primitive === skill.content.steps[index]!.primitive && executed.has(e.event_id));
    const last = requests.at(-1);
    if (outcome !== "success" && complete && last && failedAfterReplay(events, last.event_id)) {
      return { id: u.id, ok:false, error:"失败发生在技能结束后，跳过记分" };
    }
    const ok = outcome === "success" && complete;
    const r = manager.recordOutcome(u.id, { ok, at: now, runId: requests[0]?.run_id });
    return { id: u.id, ok, ...(r.state ? { state: r.state } : {}), ...(r.error ? { error: r.error } : {}) };
  });
}
