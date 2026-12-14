import type { Playbook } from "./playbook.ts";

/**
 * 知识污染记录（P1-6）：同一条流程在近期**连续失败两次**，就不再当成「偶然一次」——
 * 标为存疑、进复验队列。知识只降分不淘汰是原来的做法：分数慢慢掉，但没人知道该去看它。
 *
 * 只看窗口内的失败：半年前的失败说明不了今天（app 早改版了），那部分交给置信度的时间衰减。
 */

/** 窗口：14 天（与置信度半衰期同一量级，便于对照）。 */
export const POLLUTION_WINDOW_DAYS = 14;
/** 窗口内失败达到这个数就存疑。 */
export const POLLUTION_FAILURES = 2;

const DAY = 24 * 60 * 60 * 1000;

/** 窗口内失败了几次。 */
export function failuresWithin(pb: Playbook, now: number, windowDays: number = POLLUTION_WINDOW_DAYS): number {
  const since = now - windowDays * DAY;
  return pb.outcomes.filter((o) => !o.success && o.at >= since).length;
}

/** 是否存疑：失效的不算（失效是更强的结论）。 */
export function isSuspect(pb: Playbook, now: number, windowDays: number = POLLUTION_WINDOW_DAYS): boolean {
  if (pb.invalid) return false;
  return failuresWithin(pb, now, windowDays) >= POLLUTION_FAILURES;
}

/** 需要复验的流程：存疑的那些，最近失败多的排前面。 */
export function suspects(playbooks: Iterable<Playbook>, now: number, windowDays: number = POLLUTION_WINDOW_DAYS): Playbook[] {
  return [...playbooks]
    .filter((pb) => isSuspect(pb, now, windowDays))
    .sort((a, b) => failuresWithin(b, now, windowDays) - failuresWithin(a, now, windowDays));
}
