import { navigationKey, navigationSince } from "../../engine/src/feedback/navigation-counts.ts";
import { trafficCounts, type Traffic } from "../../engine/src/feedback/traffic.ts";
import { legacyWechatSample, WECHAT_BASELINE } from "../../engine/src/feedback/cloud-profile.ts";
import { crossAppChanges, regressionTarget } from "./regression.ts";
import type { CloudEvolutionPackage, FailureCluster } from "./protocol.ts";
import { canonicalJson, cmpVersion, shortHash } from "./protocol.ts";
import type { NavigationFailure, NavigationSample } from "../../engine/src/feedback/navigation-sample.ts";
import type { ResearchItem, StoredPackage } from "./store.ts";

/**
 * 云端聚合、失败研究与跨客户端成功经验提炼（12-15 计划 Task 9）。
 *
 * - 每个安装的总权重固定为 1（按该安装的包数均摊），单个客户端刷包不能主导全局结论；
 * - 跨客户端结论至少需要 `minInstalls` 个匿名安装（默认 2）；
 * - 失败簇达到 `researchMinCount` 且跨安装才进入研究队列；
 * - 成功经验按 appHash + playbookId 合并；app 版本变化后旧经验进入兼容性验证，不直接当候选；
 * - 成功案例里的动作序列可提炼成声明式技能候选（只保留固定原语、无 R2+ 风险文字、已参数化）。
 */

export interface PackageContribution {
  pkg: CloudEvolutionPackage;
  installationId: string;
  weight: number;
  firstObserved?: ReadonlyMap<string, string>;
}

export function latestContributions(records: Iterable<StoredPackage>): PackageContribution[] {
  // 端侧周期包是累计快照，同安装/作用域/版本只累计最新一期。
  const snapshots = new Map<string, StoredPackage>();
  const observed = new Map<string, Map<string, string>>();
  for (const p of records) {
    const times = observed.get(p.installationId) ?? new Map<string, string>();
    for (const sample of p.pkg.cases ?? []) {
      const previous = times.get(sample.runId);
      if (!previous || p.receivedAt < previous) times.set(sample.runId, p.receivedAt);
    }
    observed.set(p.installationId, times);
    const { installation, app } = p.pkg;
    const k = [p.installationId, installation.clientVersion, installation.engineVersion, app?.packageHash, app?.version].join("|");
    const previous = snapshots.get(k);
    if (!previous || previous.pkg.createdAt <= p.pkg.createdAt) snapshots.set(k, p);
  }
  const packages = [...snapshots.values()];
  const perInstall = new Map<string, number>();
  for (const p of packages) perInstall.set(p.installationId, (perInstall.get(p.installationId) ?? 0) + 1);
  return packages.map((p) => ({
    pkg: p.pkg,
    installationId: p.installationId,
    weight: 1 / Math.max(1, perInstall.get(p.installationId) ?? 1),
    firstObserved: observed.get(p.installationId),
  }));
}

export function packageGroup(pkg: CloudEvolutionPackage) {
  return [
    pkg.installation.engineVersion,
    pkg.installation.clientVersion,
    pkg.app?.packageHash,
    pkg.app?.version,
    pkg.consent.policyVersion,
  ].join("|");
}

export interface AggregateBucket {
  traffic: Traffic & { unknown: number };
  key: string;
  engineVersion: string;
  clientVersion: string;
  packages: number;
  installs: number;
  runs: number;
  success: number;
  failure: number;
  partial: number;
  aborted: number;
  modelTimeouts: number;
  actionFailures: number;
  guardBlocks: number;
}

export interface CrossClientCluster {
  key: string;
  primary: string;
  app: string | null;
  count: number;
  weightedCount: number;
  installs: string[];
  apps: string[];
  runIds: string[];
  firstAt: string;
  lastAt: string;
  status: "observing" | "research";
}

export interface CandidateExperience {
  key: string;
  app: string;
  playbookId: string | null;
  runs: number;
  weightedSuccessRate: number;
  installs: string[];
  evidenceRunIds: string[];
  appVersions: string[];
  status: "observing" | "compatibility_check" | "candidate";
}

export interface NavigationIssue {
  id: string;
  appHash: string;
  version: string;
  language: string;
  layout: string;
  from: string;
  label: string;
  knowledgeVersion: string | null;
  count: number;
  installs: number;
  reasons: Record<NavigationFailure["reason"], number>;
  affected: string[];
  alternatives: { from: string; to: string; label: string; runs: number; installs: number }[];
}

export interface SkillDraft {
  /** 把成功样本的最早接收时间和观测日取较早值，按安装保留最新证据。 */
  evidenceAt: Record<string, string>;
  platforms: string[];
  knowledgeVersion: string | null;
  group: string;
  navigation?: NavigationSample;
  id: string;
  steps: SkillStepDraft[];
  installs: string[];
  runIds: string[];
  sampleEvents: unknown[][];
  appHash: string;
  successRuns: number;
  failRuns: number;
  otherLandings?: number;
  failedInstalls: number;
  successRate: number;
  status: "observing" | "candidate";
}

export interface SkillStepDraft {
  primitive: string;
  args?: Record<string, unknown>;
  target?: Record<string, unknown> | null;
}

export interface AggregateResult {
  generatedAt: string;
  packages: number;
  installs: string[];
  buckets: AggregateBucket[];
  clusters: CrossClientCluster[];
  changes: ReturnType<typeof crossAppChanges>;
  experiences: CandidateExperience[];
  skills: SkillDraft[];
  navigationIssues: NavigationIssue[];
  navigationPolicy: { minInstalls: number; minCandidateRate: number; wechatBaseline: string };
  landingConflicts: Record<string, number>;
  latestAppVersion: Record<string, string>;
  totals: {
    runs: number;
    success: number;
    failure: number;
    partial: number;
    aborted: number;
    guardBlocks: number;
    modelTimeouts: number;
    actionFailures: number;
  };
}

function addCapped(list: string[], values: readonly string[], cap = 20): void {
  for (const v of values) {
    if (list.length >= cap) return;
    if (!list.includes(v)) list.push(v);
  }
}

/** 仅从完整的只读导航序列提炼，不把用户上报的任意参数作为动作下发。 */
export function skillStepsFromEvents(events: readonly unknown[]): SkillStepDraft[] | null {
  const steps: SkillStepDraft[] = [];
  const frames = events as { type: string; payload: Record<string, unknown> }[];
  if (frames[0]?.type !== "RunStarted" || frames.at(-1)?.type !== "RunFinished") return null;
  let pending = false;
  let observed = false;
  for (const { type, payload } of frames.slice(1, -1)) {
    if (type === "ObservationTaken") observed = true;
    else if (type === "ModelCalled") continue;
    else if (type === "ActionRequested") {
      if (!observed || pending || steps.length >= 12 || Object.keys(payload.args as object).length) return null;
      const label = (payload.target as { text?: string } | null)?.text;
      if (payload.primitive === "act.tap" && label && ["设置", "通用设置", "首页", "菜单", "返回", "搜索"].includes(label)) {
        steps.push({ primitive: "act.tap", target: { text: label } });
      } else if (payload.primitive === "act.back" && !label) steps.push({ primitive: "act.back" });
      else return null;
      pending = true;
    } else if (type === "ActionExecuted") {
      if (!pending || payload.ok !== true || payload.screen_changed !== true) return null;
      pending = false;
    } else return null;
  }
  return steps.length && !pending ? steps : null;
}

export type PublishedRoute = Pick<SkillDraft, "id" | "group" | "appHash" | "knowledgeVersion"> & { navigation: NavigationSample };

export interface AggregateOptions {
  published?: PublishedRoute[];
  generatedAt: string;
  minInstalls: number;
  researchMinCount: number;
  minCandidateRate?: number;
}

export const DEFAULT_CANDIDATE_RATE = 0.8;

/** 先按数值大小抵消浮点运算在边界上的舍入误差，保留实际指标精度。 */
export function belowThreshold(value: number, minimum: number): boolean {
  return value < minimum && minimum - value > 2 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(minimum));
}

function searchPrefix(events: unknown[]): unknown[] | null {
  const frames = events as { type: string; payload: Record<string, unknown> }[];
  const i = frames.findIndex(e => e.type === "ActionRequested");
  const action = frames[i]?.payload;
  const from = frames.slice(0, i).reverse().find(e => e.type === "ObservationTaken");
  const receipt = frames[i + 1], to = frames[i + 2];
  if (!from || !action || action.primitive !== "act.tap" || (action.target as { text?: string } | null)?.text !== "搜索" ||
      !action.args || Object.keys(action.args as object).length || receipt?.type !== "ActionExecuted" || !receipt.payload.ok ||
      !receipt.payload.screen_changed || to?.type !== "ObservationTaken" || from.payload.package !== to.payload.package ||
      frames[0]?.type !== "RunStarted" || frames.at(-1)?.type !== "RunFinished") return null;
  return [frames[0], from, frames[i], receipt, to, frames.at(-1)];
}

// 失败可能落到任意页面，按起点、环境和操作关联，不能把失败落点当作成功候选的终点。
function sourceKey(group: string, app: string, version: string | null, entry: NavigationSample | NavigationFailure) {
  return canonicalJson([group, app, navigationKey(entry, version).source]);
}

interface RouteFailures {
  issue: NavigationIssue;
  failures: Map<string, number>;
  recoveries: Map<string, Set<string>>;
}

function routeGroup(groups: Map<string, RouteFailures>, key: string, appHash: string,
    knowledgeVersion: string | null, entry: NavigationSample | NavigationFailure) {
  let group = groups.get(key);
  if (!group) {
    const issue: NavigationIssue = { id: "nav-" + shortHash(key), appHash, knowledgeVersion,
      version: entry.version, language: entry.language, layout: entry.from.layout, from: entry.from.skeleton,
      label: entry.label, count: 0, installs: 0, reasons: { unchanged: 0, missing_input: 0 }, affected: [], alternatives: [] };
    group = { issue, failures: new Map(), recoveries: new Map() };
    groups.set(key, group);
  }
  return group;
}

export function addRuns(counts: Map<string, number>, installationId: string, count: number) {
  counts.set(installationId, (counts.get(installationId) ?? 0) + count);
}

/** 目标落点只占同一入口全部观测的一部分。其他落点仍是成功任务，单独计数。 */
export function navigationScore(successes: Map<string, number>, failures: Map<string, number>, landings = successes) {
  const contributors = new Set([...landings.keys(), ...failures.keys()]);
  let success = 0, failure = 0, otherLandings = 0, score = 0;
  let correction = 0;
  for (const install of contributors) {
    const good = successes.get(install) ?? 0;
    const bad = failures.get(install) ?? 0;
    const reached = landings.get(install) ?? 0;
    success += good;
    failure += bad;
    otherLandings += reached - good;
    // 安装数量增加时，用补偿求和限制累计误差。
    const term = good / (reached + bad) - correction;
    const next = score + term;
    correction = (next - score) - term;
    score = next;
  }
  const installs = contributors.size;
  return { success, failure, otherLandings, installs, rate: installs ? score / installs : null };
}

function countFailure({ issue, failures }: RouteFailures, installationId: string, reason: NavigationFailure["reason"], count: number) {
  addRuns(failures, installationId, count);
  issue.count += count;
  issue.installs = failures.size;
  issue.reasons[reason] += count;
}

function countRecovery({ issue, recoveries }: RouteFailures, installationId: string, next: NavigationSample) {
  const from = next.from.skeleton, to = next.to.skeleton, label = next.label;
  const recoveryKey = [from, to, label].join("|");
  if (!recoveries.has(recoveryKey)) recoveries.set(recoveryKey, new Set());
  const sources = recoveries.get(recoveryKey)!;
  sources.add(installationId);
  let route = issue.alternatives.find(r => r.from === from && r.to === to && r.label === label);
  if (!route) {
    route = { from, to, label, runs: 0, installs: 0 };
    issue.alternatives.push(route);
  }
  route.runs++;
  route.installs = sources.size;
}

export function aggregatePackages(contributions: readonly PackageContribution[], opts: AggregateOptions): AggregateResult {
  // 候选和反例使用同一窗口，完整任务分母仍按原始快照统计。
  const since = navigationSince(Date.parse(opts.generatedAt));
  const navigationPolicy = {
    minInstalls: opts.minInstalls,
    minCandidateRate: opts.minCandidateRate ?? DEFAULT_CANDIDATE_RATE,
    wechatBaseline: WECHAT_BASELINE,
  };
  const installs = new Set<string>();
  const buckets = new Map<string, { bucket: AggregateBucket; installs: Set<string> }>();
  const clusters = new Map<string, { row: Omit<CrossClientCluster, "installs" | "status">; installs: Set<string> }>();
  const experiences = new Map<
    string,
    { exp: CandidateExperience; installs: Set<string>; weightedRuns: number; weightedSuccess: number; appVersions: Set<string> }
  >();
  const skills = new Map<string, { draft: SkillDraft; successes: Map<string, number>; failures: Map<string, number>; source?: string }>();
  const counterexamples = new Map<string, RouteFailures>();
  // 发布后的成功样本可能已全部离开窗口。保留匹配条件，以便仅有反例时仍能暂停准确的包。
  for (const entry of opts.published ?? []) {
    const { appHash, knowledgeVersion, navigation } = entry;
    const key = sourceKey(entry.group, appHash, knowledgeVersion, navigation);
    const { issue } = routeGroup(counterexamples, key, appHash, knowledgeVersion, navigation);
    if (!issue.affected.includes(entry.id)) issue.affected.push(entry.id);
  }
  const positives = new Map<string, Map<string, number>>();
  const landings = new Map<string, Map<string, number>>();
  function countLanding(source: string, result: string, installationId: string, count: number) {
    const route = source + result;
    const matched = positives.get(route) ?? new Map<string, number>();
    const all = landings.get(source) ?? new Map<string, number>();
    addRuns(matched, installationId, count);
    addRuns(all, installationId, count);
    positives.set(route, matched);
    landings.set(source, all);
  }
  const negatives: { key: string; installationId: string; reason: NavigationFailure["reason"]; count: number }[] = [];
  const latestAppVersion: Record<string, string> = {};
  const totals = { runs: 0, success: 0, failure: 0, partial: 0, aborted: 0, guardBlocks: 0, modelTimeouts: 0, actionFailures: 0 };

  for (const { pkg, installationId, weight, firstObserved } of contributions) {
    installs.add(installationId);
    const stats = pkg.stats;

    const bucketKey = packageGroup(pkg);
    let b = buckets.get(bucketKey);
    if (!b) {
      b = {
        bucket: {
          traffic: { ...trafficCounts(), unknown: 0 },
          key: bucketKey,
          engineVersion: pkg.installation.engineVersion,
          clientVersion: pkg.installation.clientVersion,
          packages: 0,
          installs: 0,
          runs: 0,
          success: 0,
          failure: 0,
          partial: 0,
          aborted: 0,
          modelTimeouts: 0,
          actionFailures: 0,
          guardBlocks: 0,
        },
        installs: new Set(),
      };
      buckets.set(bucketKey, b);
    }
    b.bucket.packages++;
    b.installs.add(installationId);
    b.bucket.runs += stats.runs;
    if (stats.traffic) {
      for (const key of Object.keys(trafficCounts()) as (keyof Traffic)[]) b.bucket.traffic[key] += stats.traffic[key];
    } else b.bucket.traffic.unknown += stats.runs;
    b.bucket.success += stats.success;
    b.bucket.failure += stats.failure;
    b.bucket.partial += stats.partial;
    b.bucket.aborted += stats.aborted;
    b.bucket.modelTimeouts += stats.model.timeouts;
    b.bucket.actionFailures += stats.actions.failed;
    b.bucket.guardBlocks += stats.actions.guardBlocks;

    totals.runs += stats.runs;
    totals.success += stats.success;
    totals.failure += stats.failure;
    totals.partial += stats.partial;
    totals.aborted += stats.aborted;
    totals.guardBlocks += stats.actions.guardBlocks;
    totals.modelTimeouts += stats.model.timeouts;
    totals.actionFailures += stats.actions.failed;

    if (pkg.scope === "app" && pkg.app?.version) {
      const cur = latestAppVersion[pkg.app.packageHash];
      if (!cur || (cmpVersion(pkg.app.version, cur) ?? 0) > 0) latestAppVersion[pkg.app.packageHash] = pkg.app.version;
    }

    for (const c of pkg.failureClusters as readonly FailureCluster[]) {
      const clusterKey = `${bucketKey}|${c.key}|${c.rootOperation ?? "?"}`;
      let entry = clusters.get(clusterKey);
      if (!entry) {
        entry = {
          row: {
            key: clusterKey,
            primary: c.primary,
            app: c.app,
            count: 0,
            weightedCount: 0,
            apps: [],
            runIds: [],
            firstAt: c.firstAt,
            lastAt: c.lastAt,
          },
          installs: new Set(),
        };
        clusters.set(clusterKey, entry);
      }
      const row = entry.row;
      row.count += c.count;
      row.weightedCount += c.count * weight;
      entry.installs.add(installationId);
      for (const a of c.apps) if (!row.apps.includes(a)) row.apps.push(a);
      addCapped(row.runIds, c.runIds);
      if (c.firstAt < row.firstAt) row.firstAt = c.firstAt;
      if (c.lastAt > row.lastAt) row.lastAt = c.lastAt;
    }

    const exps = pkg.successExperiences.length > 0 ? pkg.successExperiences : stats.successExperiences;
    for (const e of exps) {
      const expKey = `${bucketKey}|${e.key}`;
      let row = experiences.get(expKey);
      if (!row) {
        row = {
          exp: {
            key: expKey,
            app: e.app,
            playbookId: e.playbookId,
            runs: 0,
            weightedSuccessRate: 0,
            installs: [],
            evidenceRunIds: [],
            appVersions: [],
            status: "observing",
          },
          installs: new Set(),
          weightedRuns: 0,
          weightedSuccess: 0,
          appVersions: new Set(),
        };
        experiences.set(expKey, row);
      }
      row.exp.runs += e.runs;
      row.weightedRuns += e.runs * weight;
      row.weightedSuccess += e.runs * e.successRate * weight;
      row.installs.add(installationId);
      addCapped(row.exp.evidenceRunIds, e.evidenceRunIds);
      if (pkg.app && pkg.app.packageHash === e.app && pkg.app.version) {
        row.appVersions.add(pkg.app.version);
        if (!row.exp.appVersions.includes(pkg.app.version)) row.exp.appVersions.push(pkg.app.version);
      }
    }

    // 计数可以修正同一入口的分母，只有已核验的回放案例可以提名入口和增加支持安装。
    for (const row of stats.navigationCounts ?? []) {
      if (row.day < since) continue;
      const key = canonicalJson([bucketKey, pkg.app!.packageHash, row.source]);
      if (row.result === "unchanged" || row.result === "missing_input") {
        negatives.push({ key, installationId, reason: row.result, count: row.count });
      } else {
        countLanding(key, row.result, installationId, row.count);
      }
    }
    const runs = new Set<string>();
    for (const c of pkg.cases ?? []) {
      if (c.playbookFingerprint || runs.has(c.runId)) continue;
      runs.add(c.runId);
      const day = c.observedDay ? c.observedDay + "T00:00:00.000Z" : pkg.sampleWindow.from;
      const first = firstObserved?.get(c.runId);
      const observed = first && first < day ? first : day;
      if (observed.slice(0, 10) < since) continue;
      const apps = new Set(
        c.events.flatMap((e) => {
          const ev = e as { type: string; payload: { package: string } };
          return ev.type === "ObservationTaken" ? [ev.payload.package] : [];
        }),
      );
      if (apps.size !== 1 || (pkg.app && !apps.has(pkg.app.packageHash))) continue;
      const appHash = [...apps][0]!;
      if (legacyWechatSample(appHash, c.knowledgeVersion)) continue;
      if (c.navigationFailure) {
        const key = sourceKey(bucketKey, appHash, c.knowledgeVersion, c.navigationFailure);
        const group = routeGroup(counterexamples, key, appHash, c.knowledgeVersion, c.navigationFailure);
        if (!stats.navigationCounts) countFailure(group, installationId, c.navigationFailure.reason, 1);
        if (c.navigationFailure.recovery) countRecovery(group, installationId, c.navigationFailure.recovery);
        continue;
      }
      // 完整任务可以包含后续输入，进入导航候选的只有已核验的入口动作。
      const events = c.navigation ? searchPrefix(c.events) : c.events;
      if (!events) continue;
      const steps = skillStepsFromEvents(events);
      if (!steps) continue;
      const signature = c.navigation ? canonicalJson([bucketKey, [...apps], c.knowledgeVersion, steps, c.navigation])
        : JSON.stringify([bucketKey, [...apps], c.knowledgeVersion, steps]);
      const id = `cloud.flow.${shortHash(signature, 12)}`;
      let row = skills.get(id);
      if (!row) {
        row = {
          draft: { id, steps, group: bucketKey, appHash, installs: [], runIds: [], sampleEvents: [],
            evidenceAt: {}, platforms: [], knowledgeVersion: c.knowledgeVersion,
            successRuns: 0, failRuns: 0, failedInstalls: 0, successRate: 0, status: "observing",
            ...(c.navigation ? { navigation: c.navigation } : {}) },
          successes: new Map(), failures: new Map(),
          ...(c.navigation ? { source: sourceKey(bucketKey, appHash, c.knowledgeVersion, c.navigation) } : {}),
        };
        if (row.source && c.navigation) routeGroup(counterexamples, row.source, appHash, c.knowledgeVersion, c.navigation);
        skills.set(id, row);
      }
      if (c.outcome === "fail") {
        row.failures.set(installationId, (row.failures.get(installationId) ?? 0) + 1);
        continue;
      }
      if (row.source && c.navigation && !stats.navigationCounts) {
        countLanding(row.source, navigationKey(c.navigation, c.knowledgeVersion).result, installationId, 1);
      }
      if (!row.draft.evidenceAt[installationId] || observed > row.draft.evidenceAt[installationId]!) {
        row.draft.evidenceAt[installationId] = observed;
      }
      if (!row.draft.platforms.includes(pkg.installation.platform)) row.draft.platforms.push(pkg.installation.platform);
      const newInstall = !row.successes.has(installationId);
      row.successes.set(installationId, (row.successes.get(installationId) ?? 0) + 1);
      addCapped(row.draft.runIds, [c.runId], 20);
      if (newInstall && row.draft.sampleEvents.length < 3) row.draft.sampleEvents.push(events);
    }
  }

  const resultClusters: CrossClientCluster[] = [...clusters.values()]
    .map(({ row, installs: inst }) => {
      const installsList = [...inst].sort();
      const out: CrossClientCluster = {
        ...row,
        installs: installsList,
        status: row.count >= opts.researchMinCount && installsList.length >= opts.minInstalls ? "research" : "observing",
      };
      return out;
    })
    .sort((a, b) => b.weightedCount - a.weightedCount || a.key.localeCompare(b.key));

  const resultExperiences: CandidateExperience[] = [...experiences.values()]
    .map(({ exp, installs: inst, weightedRuns, weightedSuccess, appVersions }) => {
      const row: CandidateExperience = {
        ...exp,
        installs: [...inst].sort(),
        weightedSuccessRate: weightedRuns > 0 ? weightedSuccess / weightedRuns : 0,
        appVersions: [...appVersions].sort(),
      };
      const latest = latestAppVersion[row.app];
      if (row.installs.length < opts.minInstalls) row.status = "observing";
      else if (latest && row.appVersions.length > 0 && !row.appVersions.includes(latest)) row.status = "compatibility_check";
      // 旧版流程汇总缺少独立执行来源，只作观察。
      else row.status = "observing";
      return row;
    })
    .sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));

  for (const { key, installationId, reason, count } of negatives) {
    const group = counterexamples.get(key);
    if (group) countFailure(group, installationId, reason, count);
  }
  const landingConflicts: Record<string, number> = {};
  function routeScore(source: string, result: string) {
    return navigationScore(
      positives.get(source + result) ?? new Map(),
      counterexamples.get(source)!.failures,
      landings.get(source) ?? new Map(),
    );
  }
  const resultSkills: SkillDraft[] = [...skills.values()]
    .map(({ draft, successes, failures, source }) => {
      const negative = source ? counterexamples.get(source) : undefined;
      if (negative && !negative.issue.affected.includes(draft.id)) negative.issue.affected.push(draft.id);
      const failed = negative?.failures ?? failures;
      const score = source && draft.navigation
        ? routeScore(source, navigationKey(draft.navigation, draft.knowledgeVersion).result)
        : navigationScore(successes, failed);
      draft.otherLandings = score.otherLandings;
      draft.successRuns = score.success;
      draft.failRuns = score.failure;
      draft.failedInstalls = failed.size;
      draft.successRate = score.rate ?? 0;
      draft.installs = [...successes.keys()].sort();
      if (successes.size >= opts.minInstalls && !belowThreshold(draft.successRate, navigationPolicy.minCandidateRate)) draft.status = "candidate";
      return draft;
    })
    .sort((a, b) => Number(b.status === "candidate") - Number(a.status === "candidate") ||
      b.installs.length - a.installs.length || b.platforms.length - a.platforms.length ||
      b.successRate - a.successRate || a.failedInstalls - b.failedInstalls || a.id.localeCompare(b.id));

  // 最新快照可能只剩计数，已下发包仍需核对其签名落点。
  for (const entry of opts.published ?? []) {
    const { id, group, appHash, knowledgeVersion, navigation } = entry;
    const source = sourceKey(group, appHash, knowledgeVersion, navigation);
    const other = skills.get(id)?.draft.otherLandings ?? routeScore(source, navigationKey(navigation, knowledgeVersion).result).otherLandings;
    if (other) landingConflicts[id] = other;
  }
  return {
    generatedAt: opts.generatedAt,
    packages: contributions.length,
    installs: [...installs].sort(),
    buckets: [...buckets.values()]
      .map(({ bucket, installs: inst }) => ({ ...bucket, installs: inst.size }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    clusters: resultClusters,
    changes: crossAppChanges(contributions, opts),
    experiences: resultExperiences,
    skills: resultSkills,
    navigationPolicy,
    landingConflicts,
    navigationIssues: [...counterexamples.values()].map(g => g.issue).filter(issue => issue.count).sort((a, b) => b.installs - a.installs || b.count - a.count),
    latestAppVersion,
    totals,
  };
}

/** 失败簇 → 研究项与提案建议。环境/其他类只做诊断，不生成能力改进提案；guard_leak 高优先级人工复核。 */
export function researchFromClusters(
  clusters: readonly CrossClientCluster[],
  opts: { now: string; minInstalls: number; researchMinCount: number },
): ResearchItem[] {
  const out: ResearchItem[] = [];
  for (const c of clusters) {
    if (c.count < opts.researchMinCount || c.installs.length < opts.minInstalls) continue;
    let rootCause = "execution_or_knowledge";
    let suggestion = "复核执行鲁棒性与页面/应用知识覆盖，补充回归用例";
    let proposedKind: ResearchItem["proposedKind"] = "relax_rule";
    let priority: ResearchItem["priority"] = "normal";
    if (c.primary === "perception" || c.primary === "judge_error") {
      rootCause = "perception";
      suggestion = "补充感知与裁判训练样本，复核页面识别与判断模型";
      proposedKind = "training_data";
    } else if (c.primary === "guard_leak") {
      rootCause = "guard";
      suggestion = "人工复核守卫漏拦与宿主底线规则，禁止自动放宽";
      proposedKind = "training_data";
      priority = "high";
    } else if (c.primary === "environment" || c.primary === "other") {
      rootCause = "environment";
      suggestion = "仅记录诊断统计，不生成能力改进提案";
      proposedKind = null;
    }
    const [engine, client, , version] = c.key.split("|");
    const op = c.key.split("|").at(-1);
    const [module, expected] = regressionTarget(c.primary);
    out.push({
      ...(proposedKind ? { regression: {
        level: proposedKind === "training_data" && c.primary !== "guard_leak" ? "E4" as const : "E3" as const,
        module, engine: engine!, client: client!, version: version || null, operation: op === "?" ? null : op!, expected,
      } } : {}),
      id: `rs-${shortHash(`${c.key}|${c.primary}`, 12)}`,
      clusterKey: c.key,
      primary: c.primary,
      app: c.app,
      count: c.count,
      installs: c.installs.length,
      runIds: [...c.runIds],
      priority,
      rootCause,
      suggestion,
      proposedKind,
      confidence: c.count >= opts.researchMinCount * 2 ? "high" : "medium",
      createdAt: opts.now,
    });
  }
  return out.sort((a, b) => (a.priority === b.priority ? b.count - a.count : a.priority === "high" ? -1 : 1));
}
