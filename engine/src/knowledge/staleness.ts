import { Confidence } from "../shared/confidence.ts";
import type { Playbook } from "./playbook.ts";
import { failuresWithin, isSuspect } from "./pollution.ts";

/**
 * 过期检测：**可信流程久未成功**，很可能界面已经变了。
 *
 * 为什么单独一条：存疑（pollution）看的是「近期失败」，可过期流程在没人跑之前一次都不会失败——
 * 它不会自己暴露。真机上的第一次续跑验证就撞到了这件事：两周前录的可信流程，
 * 界面改版后连续三次点不动，被判卡死，用户第一次遇到时才知道。
 *
 * 判定口径：
 * - 只有**可信**的流程承担过期义务；候选本来就要在复验里重跑；
 * - 「成功」只看真实跑通的那次，模型自述不算（复用回写已按 run_verified 记账）；
 * - 阈值比污染窗口短：7 天没成功值得重验一次，14 天是「已经两次失败」的窗口。
 */

/** 几天没有成功就算过期。 */
export const STALE_AFTER_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

/** 最近一次成功的时间；从未成功返回 null。 */
export function lastSuccessAt(pb: Playbook): number | null {
  let last: number | null = null;
  for (const o of pb.outcomes) {
    if (!o.success) continue;
    if (last === null || o.at > last) last = o.at;
  }
  return last;
}

/** 距最近一次成功过了几天；从未成功返回 null。 */
export function daysSinceLastSuccess(pb: Playbook, now: number): number | null {
  const last = lastSuccessAt(pb);
  return last === null ? null : Math.floor((now - last) / DAY);
}

/** 是否过期：可信，且超过阈值没有成功过。 */
export function isStale(pb: Playbook, now: number, staleDays: number = STALE_AFTER_DAYS): boolean {
  if (pb.invalid) return false;
  if (!new Confidence(pb.outcomes).isTrusted(now)) return false;
  const last = lastSuccessAt(pb);
  return last === null || now - last > staleDays * DAY;
}

export type DueReason = "suspect" | "stale";

export interface DueCandidate {
  playbook: Playbook;
  /** 为什么进队列；两个原因可能同时成立。 */
  reasons: DueReason[];
  daysSinceSuccess: number | null;
  /** 污染窗口内的失败次数。 */
  failures: number;
}

/**
 * 复验队列：存疑（近期失败）与过期（久未成功）。
 * 排序按风险：存疑优先，其中失败多的靠前；过期的按「多久没成功」从久到近。
 */
export function revalidationDue(
  playbooks: Iterable<Playbook>,
  now: number,
  opts: { staleDays?: number; limit?: number; dependencyFailures?: (pb: Playbook) => number } = {},
): DueCandidate[] {
  const staleDays = opts.staleDays ?? STALE_AFTER_DAYS;
  const out: DueCandidate[] = [];
  for (const pb of playbooks) {
    if (pb.invalid) continue;
    const reasons: DueReason[] = [];
    const dependencies = opts.dependencyFailures?.(pb) ?? 0;
    if (dependencies || isSuspect(pb, now)) reasons.push("suspect");
    if (isStale(pb, now, staleDays)) reasons.push("stale");
    if (reasons.length === 0) continue;
    out.push({
      playbook: pb,
      reasons,
      daysSinceSuccess: daysSinceLastSuccess(pb, now),
      failures: Math.max(dependencies, failuresWithin(pb, now)),
    });
  }
  out.sort((a, b) => {
    const suspectA = a.reasons.includes("suspect") ? 1 : 0;
    const suspectB = b.reasons.includes("suspect") ? 1 : 0;
    if (suspectA !== suspectB) return suspectB - suspectA;
    if (suspectA === 1 && a.failures !== b.failures) return b.failures - a.failures;
    return (b.daysSinceSuccess ?? 0) - (a.daysSinceSuccess ?? 0) ||
      b.playbook.outcomes.length - a.playbook.outcomes.length || a.playbook.id.localeCompare(b.playbook.id);
  });
  return opts.limit === undefined ? out : out.slice(0, opts.limit);
}
