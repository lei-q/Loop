import { DatabaseSync } from "node:sqlite";
import { navigationKey, navigationSince } from "../../engine/src/feedback/navigation-counts.ts";
import { addRuns, aggregatePackages, belowThreshold, latestContributions, navigationScore, packageGroup } from "./aggregate.ts";
import { canonicalJson, shortHash } from "./protocol.ts";
import type { StoredPackage } from "./store.ts";

interface CalibrationOptions {
  now: number;
  minInstalls: number;
  minCandidateRate: number;
  minHoldout: number;
  targetRate: number;
}

/** 固定安装分组，跨应用、版本和重传保持一致。 */
export function isHoldout(installationId: string) {
  return parseInt(shortHash("navigation-holdout-v1/" + installationId, 8), 16) % 5 === 0;
}

/** 从已验签入库的快照中读样本。只读打开，不运行 CloudStore 的建表、迁移、清理或发布。 */
export function calibrateNavigation(path: string, options: CalibrationOptions) {
  const { now, minInstalls, minCandidateRate, minHoldout, targetRate } = options;
  if (
    ![minInstalls, minHoldout].every((n) => Number.isSafeInteger(n) && n >= 2) ||
    ![minCandidateRate, targetRate].every((n) => Number.isFinite(n) && n > 0 && n <= 1)
  ) {
    throw Error("两组最低安装数须为至少 2 的整数，成功率须大于 0 且不超过 1");
  }
  const generatedAt = new Date(now).toISOString();
  const since = navigationSince(now);
  const db = new DatabaseSync(path, { readOnly: true });
  function* records() {
    const query = db.prepare("SELECT content FROM records WHERE collection='packages' ORDER BY rowid");
    for (const row of query.iterate()) {
      const record = JSON.parse(String(row.content)) as StoredPackage;
      if (record.receivedAt <= generatedAt && record.pkg.createdAt <= generatedAt) yield record;
    }
  }
  let latest;
  try {
    latest = latestContributions(records());
  } finally {
    db.close();
  }
  const usable = latest.filter(
    ({ pkg }) =>
      pkg.scope === "app" &&
      pkg.app?.version &&
      pkg.consent.mode === "samples" &&
      pkg.stats.navigationCounts?.some((row) => row.day >= since),
  );
  const discovery = usable.filter((p) => !isHoldout(p.installationId));
  const holdout = usable.filter((p) => isHoldout(p.installationId));
  const dataset = "set-" + shortHash(canonicalJson(usable.map((p) => p.pkg.integrity.digest).sort()), 16);
  const { skills } = aggregatePackages(discovery, {
    generatedAt,
    minInstalls,
    minCandidateRate,
    researchMinCount: minInstalls,
  });
  const selected = skills.filter((s) => s.navigation && s.status === "candidate");
  const results = selected.map((skill) => {
    const entry = skill.navigation!;
    const { source, result } = navigationKey(entry, skill.knowledgeVersion);
    const successes = new Map<string, number>();
    const failures = new Map<string, number>();
    const landings = new Map<string, number>();
    // 留出组可以只有反例，也可能没有回放案例。两种情形都要核对所有计数。
    for (const { pkg, installationId } of holdout) {
      if (packageGroup(pkg) !== skill.group) continue;
      for (const row of pkg.stats.navigationCounts!) {
        if (row.day < since || row.source !== source) continue;
        if (row.result === "unchanged" || row.result === "missing_input") {
          addRuns(failures, installationId, row.count);
        } else {
          addRuns(landings, installationId, row.count);
          if (row.result === result) addRuns(successes, installationId, row.count);
        }
      }
    }
    const check = navigationScore(successes, failures, landings);
    const [engine, client] = skill.group.split("|");
    const status =
      check.installs < minHoldout ? "insufficient" : belowThreshold(check.rate!, targetRate) ? "below_target" : "meets_target";
    return {
      candidate: skill.id,
      app: skill.appHash,
      engine,
      client,
      version: entry.version,
      language: entry.language,
      layout: entry.from.layout,
      knowledgeVersion: skill.knowledgeVersion,
      discovery: {
        supporting: skill.installs.length,
        rate: skill.successRate,
        success: skill.successRuns,
        otherLandings: skill.otherLandings,
        failure: skill.failRuns,
      },
      holdout: check,
      status,
    };
  });
  return {
    generatedAt,
    since,
    dataset,
    split: "navigation-holdout-v1",
    thresholds: { minInstalls, minCandidateRate, minHoldout, targetRate },
    snapshots: latest.length,
    excluded: latest.length - usable.length,
    discoveryInstalls: new Set(discovery.map((p) => p.installationId)).size,
    holdoutInstalls: new Set(holdout.map((p) => p.installationId)).size,
    considered: skills.filter((s) => s.navigation).length,
    selected: results.length,
    results,
  };
}
