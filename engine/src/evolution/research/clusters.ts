import { buildResearchDigest } from "./digest.ts";
import type { ResearchCandidate } from "./research.ts";

/**
 * 跨运行失败聚类（P4）：把还没研究过的失败运行按「app + 失败标签」归成簇，先看哪类失败重复得多。
 * 只做统计与排序，不带任务原文、控件文字或账号信息；同一 runId 只算一次。
 */

export interface FailureCluster {
  key: string;
  app: string | null;
  failureTag: string | null;
  count: number;
  runIds: string[];
}

/** 按簇大小从多到少；同大小按 key 稳定排序。 */
export function clusterFailedRuns(candidates: readonly ResearchCandidate[]): FailureCluster[] {
  const map = new Map<string, FailureCluster>();
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.runId)) continue;
    seen.add(c.runId);
    const d = buildResearchDigest(c.events);
    const key = `${d.app ?? "?"}|${d.failureTag ?? "none"}`;
    let cluster = map.get(key);
    if (!cluster) {
      cluster = { key, app: d.app, failureTag: d.failureTag, count: 0, runIds: [] };
      map.set(key, cluster);
    }
    cluster.count += 1;
    cluster.runIds.push(c.runId);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** 给研究 worker 的背景一句话：同类失败重复出现时提示它不是孤例。 */
export function clusterContext(clusters: readonly FailureCluster[], runId: string): string | null {
  const hit = clusters.find((c) => c.runIds.includes(runId));
  if (!hit || hit.count < 2) return null;
  return `同类失败：app ${hit.app ?? "未知"} 上失败标签「${hit.failureTag ?? "无"}」共有 ${hit.count} 次（本次是其中之一）。`;
}
