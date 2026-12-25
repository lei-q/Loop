import type { FailureTag } from "../trajectory/events.ts";
import { buildSnapshot, dedupeSummaries, type EvolutionSnapshot, type RunSummary } from "./telemetry.ts";

/**
 * 本地失败聚合与成功经验提炼（12-15 计划 Task 3）：把一批 RunSummary 聚成快照、失败簇与鲁棒性指标。
 * 纯函数；输入顺序不影响结果；重复 runId 不重复计数；只含聚合事实，不带任务原文、控件文字或账号 ID。
 */

export interface FailureCluster {
  key: string;
  primary: FailureTag;
  secondary: FailureTag | null;
  app: string | null;
  rootOperation: string | null;
  count: number;
  apps: string[];
  runIds: string[];
  firstAt: string;
  lastAt: string;
  /** 被排除在能力统计之外的次数（人为取消、中断、aborted）。 */
  excluded: number;
}

export interface AnalysisResult {
  snapshot: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  robustness: {
    actionFailureRate: number;
    modelTimeoutRate: number;
    guardBlockRate: number;
    /** 出过错（动作失败或被守卫拦）之后仍然成功的比例；靠知识协助（示范）的不算自愈。 */
    recoveredAfterFailureRate: number;
    /** 靠知识协助（请求人示范）才做完的运行数，单独统计，不虚增自愈率。 */
    demonstrationDigested: number;
  };
}

function rate(n: number, d: number): number {
  return d > 0 ? n / d : 0;
}

export function analyzeSummaries(input: readonly RunSummary[], generatedAt: string): AnalysisResult {
  const unique = dedupeSummaries(input).sort((a, b) => a.runId.localeCompare(b.runId));
  const snapshot = buildSnapshot(unique, generatedAt);

  const clusters = new Map<string, FailureCluster>();
  let troubled = 0;
  let recovered = 0;
  let demonstrationDigested = 0;
  for (const s of unique) {
    if (s.outcome === "aborted") continue;
    const hadTrouble = s.actionFailures > 0 || s.guardBlocks > 0;
    if (s.assistance.knowledge > 0) demonstrationDigested++;
    if (hadTrouble) {
      troubled++;
      if (s.outcome === "success" && s.assistance.knowledge === 0) recovered++;
    }
    if (s.outcome !== "fail") continue;
    const tag: FailureTag = s.failureTag ?? "other";
    const key = [tag, s.app ?? "?", ...(s.rootOperation ? [s.rootOperation] : [])].join("|");
    const c = clusters.get(key) ?? {
      key,
      primary: tag,
      secondary: null,
      app: s.app,
      rootOperation: s.rootOperation ?? null,
      count: 0,
      apps: [],
      runIds: [],
      firstAt: s.at,
      lastAt: s.at,
      excluded: 0,
    };
    c.count++;
    if (s.app && !c.apps.includes(s.app)) c.apps.push(s.app);
    if (c.runIds.length < 20 && !c.runIds.includes(s.runId)) c.runIds.push(s.runId);
    if (s.at < c.firstAt) c.firstAt = s.at;
    if (s.at > c.lastAt) c.lastAt = s.at;
    clusters.set(key, c);
  }

  const failureClusters = [...clusters.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const robustness = {
    actionFailureRate: rate(snapshot.actions.failed, snapshot.actions.total),
    modelTimeoutRate: rate(snapshot.model.timeouts, snapshot.model.calls),
    guardBlockRate: rate(snapshot.actions.guardBlocks, snapshot.actions.total),
    recoveredAfterFailureRate: rate(recovered, troubled),
    demonstrationDigested,
  };
  return { snapshot, failureClusters, robustness };
}
