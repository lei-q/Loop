import { countKey, MAX_NAVIGATION_COUNTS, navigationKey, navigationSince, type NavigationCount } from "../feedback/navigation-counts.ts";
import { navigationEvidence } from "../feedback/navigation-sample.ts";
import { trafficSource, trafficCounts } from "../feedback/traffic.ts";
import { appHashOf, rootOperationOf } from "../feedback/cloud-contract.ts";
import { navigationIntent } from "./navigation-skills.ts";
import { templateOf } from "../knowledge/playbook.ts";
import { effectKey, type Opportunity, type Effect } from "../feedback/effect.ts";
import { createHash } from "node:crypto";
import { readJson, readSnapshot, withSnapshot } from "../knowledge/persistence.ts";
import { join } from "node:path";
import { buildTelemetryPackage, type FileOutboxReporter, type TelemetryPackage, type TrajectoryReporter } from "../feedback/telemetry.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import type { AnyTrajectoryEvent, Scope } from "../trajectory/events.ts";
import { listRuns, listScopes, readRun } from "../trajectory/writer.ts";
import { analyzeSummaries, type AnalysisResult } from "./analyzer.ts";
import type { FailureReviewer } from "./attribution.ts";
import type { ModelReview, SketchResolver } from "./abstraction.ts";
import { abstractAll, ProcessedLedger } from "./evolver.ts";
import { proposalsFromAnalysis } from "./proposal-trigger.ts";
import { ProposalQueue } from "./proposals.ts";
import { buildSnapshot, summarizeRun, type RunSummary } from "./telemetry.ts";

/**
 * 进化周期入口（12-15 计划 Task 5）：一次可重跑的周期，把端侧的抽象入库、统计快照、
 * 失败簇、提案生成与脱敏上报包串起来。
 *
 * 固定顺序：abstractAll（入知识库）→ 读增量摘要 → analyzeSummaries → proposalsFromAnalysis → 落盘 → 上报包。
 * 幂等：分析账本（analysis-ledger.json）按 runId 去重，重跑不重复计数、不重复建提案；
 * 模型分析失败只影响该项并记入 warnings；`--dry-run` 不写知识、不改提案、不入 outbox。
 */

export interface EvolutionCycleOptions {
  trajectoryRoot: string;
  knowledgeDir: string;
  stateDir: string;
  now: number;
  /** 双重裁判的模型复核；不提供时规则通过的运行留待以后（awaitingReview）。 */
  review?: ModelReview;
  failureReviewer?: FailureReviewer;
  reporter?: TrajectoryReporter;
  /** 旧轨迹没有骨架摘要时从控件树重算。 */
  sketchFor?: (scope: Scope) => SketchResolver;
  /** 每轮最多复核的运行数。统计保留全部已结束运行，防止遗漏分母。 */
  maxRuns?: number;
  /** 只打印摘要，不写知识、不改提案状态、不入 outbox。 */
  dryRun?: boolean;
  /** 删除并重建分析账本与快照（不删轨迹、知识或人工审核过的提案）。 */
  rebuild?: boolean;
  /** 跳过 abstractAll（测试或只重算统计时用）。 */
  skipAbstract?: boolean;
  /** 注入到测试的 store（不传则按 knowledgeDir 打开）。 */
  store?: KnowledgeStore;
  proposalTtlDays?: number;
  /** 提案触发阈值。 */
  minRuns?: number;
  minApps?: number;
}

export interface CycleReport {
  cycleId: string;
  startedAt: string;
  finishedAt: string;
  processed: number;
  awaitingReview: number;
  awaitingAttribution: number;
  admitted: number;
  failureClusters: number;
  proposalsCreated: number;
  reportQueued: boolean;
  warnings: string[];
}

interface AnalysisLedger {
  runs: Record<string, RunSummary>;
}

function ledgerPath(stateDir: string): string {
  return join(stateDir, "analysis-ledger.json");
}

/** 读已结束的运行并按 runId 生成摘要（未结束的跳过）。 */
export function readSummaries(trajectoryRoot: string): Array<{ summary: RunSummary; events: AnyTrajectoryEvent[] }> {
  const out: Array<{ summary: RunSummary; events: AnyTrajectoryEvent[] }> = [];
  for (const scope of listScopes(trajectoryRoot)) {
    for (const runId of listRuns(trajectoryRoot, scope)) {
      const { events, corruptLines } = readRun(trajectoryRoot, scope, runId);
      if (corruptLines) continue;
      const summary = summarizeRun({ runId, events });
      if (!summary) continue; // 未结束的运行不计入
      out.push({ summary, events });
    }
  }
  return out;
}

export function authorizedRuns(root: string, sinceMs: number, now: number) {
  return readSummaries(root).filter(({summary,events}) => {
    const start = events.find(e => e.type === "RunStarted");
    return start && trafficSource(events) !== null &&
      Date.parse(start.ts) >= sinceMs && Date.parse(summary.at) <= now;
  });
}

export function effectsFor(
  rows: readonly { summary: RunSummary; events: AnyTrajectoryEvent[] }[],
  app: string,
  offer: Opportunity,
  sinceMs: number,
): Effect[] {
  const result = new Map<string, Effect>();
  const seen = new Set<string>();
  for (const { summary, events } of rows) {
    const start = events.find((e) => e.type === "RunStarted");
    const s = start?.payload,
      u = summary.usage;
    if (
      !start ||
      !s ||
      !u ||
      seen.has(summary.runId) ||
      s.trigger !== "user" ||
      s.origin !== "chat" ||
      s.target_app !== app ||
      s.demonstration_run_id ||
      s.read_only ||
      !s.app_environment ||
      Date.parse(start.ts) < sinceMs ||
      Date.parse(start.ts) >= offer.expires ||
      navigationIntent(templateOf(s.task_text).template) !== "搜索"
    )
      continue;
    // 启动页和弹窗可能没有布局。只用目标应用首个已知布局定组，避免事后按匹配结果挑帧。
    const frame = events.find((e) => e.type === "ObservationTaken" && e.payload.package === app &&
      e.payload.features?.layout && e.payload.features.layout !== "unknown");
    if (frame?.type !== "ObservationTaken") continue;
    const { version, locale } = s.app_environment;
    const language = locale.split(/[-_]/)[0]!,
      layout = frame.payload.features?.layout;
    const profile = offer.profiles.find((p) => p.version === version && p.language === language && p.layout === layout);
    if (!profile) continue;
    seen.add(summary.runId);
    const key = effectKey({ ...profile, revision: offer.revision });
    const row = result.get(key) ?? {
      ...profile,
      revision: offer.revision,
      eligible: 0,
      hit: 0,
      independent: 0,
      verified: 0,
      fallback: 0,
      human: 0,
      aborted: 0,
      environment: 0,
      decisions: 0,
      reviews: 0,
      screenshots: 0,
      steps: 0,
      tokens: 0,
      costMicros: 0,
      priced: 0,
      durationMs: 0,
    };
    const replay = u.replays.filter((r) => r.bundleId === offer.bundleId && r.attempted > 0);
    const passed = summary.outcome === "success" && u.verification === "passed" && !u.uncertain;
    row.eligible++;
    if (passed) row.verified++;
    if (replay.length) {
      row.hit++;
      if (passed && replay.every((r) => r.independent)) row.independent++;
      else if (replay.some((r) => r.modelFallback)) row.fallback++;
    }
    if (u.human) row.human++;
    if (summary.outcome === "aborted") row.aborted++;
    if (summary.failureTag === "environment" || events.some((e) => e.type === "ActionExecuted" && e.payload.gate_id))
      row.environment++;
    row.decisions += u.decisionCalls;
    row.reviews += u.reviewCalls;
    row.screenshots += u.screenshots;
    row.steps += summary.steps;
    row.tokens += u.tokens.input + u.tokens.output;
    row.durationMs += u.durationMs ?? 0;
    if (!u.missingCost && summary.cost >= 0) {
      row.priced++;
      row.costMicros += Math.round(summary.cost * 1e6);
    }
    result.set(key, row);
  }
  return [...result.values()];
}

/** 每个包一份累计结果，无运行 ID、触发词、屏幕或动作正文。 */
export function bundleUsage(root: string, sinceMs: number, now: number, runs = authorizedRuns(root, sinceMs, now)) {
  const rows = new Map<string, { success: number; failed: number; fallback: number; verified: number;
    incident: number; costMicros: number; priced: number; decisions: number; durationMs: number }>();
  for (const { summary } of runs) {
    const usage = summary.usage;
    if (!usage) continue;
    const packages = new Set(usage.replays.flatMap(r => r.bundleId && r.attempted ? [r.bundleId] : []));
    for (const id of packages) {
      if (!/^bnd-[a-f0-9]{16}$/.test(id)) continue;
      const row = rows.get(id) ?? { success: 0, failed: 0, fallback: 0, verified: 0,
        incident: 0, costMicros: 0, priced: 0, decisions: 0, durationMs: 0 };
      const steps = usage.replays.filter(r => r.bundleId === id);
      const incident = steps.some(r => r.incident);
      if (summary.outcome === "aborted" && !incident) continue;
      const completed = steps.every(r => r.independent);
      if (incident) row.incident++;
      if (usage.verification === "passed") row.verified++;
      if (incident || summary.outcome !== "success" || usage.uncertain) row.failed++;
      else if (completed && usage.verification === "passed") row.success++;
      else row.fallback++;
      if (!usage.missingCost && summary.cost >= 0) {
        row.priced++;
        row.costMicros += Math.round(summary.cost * 1_000_000);
      }
      row.durationMs += usage.durationMs ?? 0;
      row.decisions += usage.decisionCalls;
      rows.set(id, row);
    }
  }
  return rows;
}

/** 云端授权与本地学习相互独立。不能直接发送包含授权前历史的本地累计快照。 */
export function authorizedTelemetry(root: string, sinceMs: number, now: number, samples: boolean): TelemetryPackage | null {
  const rows = authorizedRuns(root, sinceMs, now);
  return rows.length ? runTelemetry(rows, now, samples) : null;
}

/** 版本固定在任务启动时。老轨迹保留在未知版本桶，不能混入新版本的复查。 */
export function feedbackSnapshots(
  rows: ReturnType<typeof authorizedRuns>,
  app: string | undefined,
  samples: boolean,
  now: number,
) {
  const groups = new Map<string, { loop: string; version: string | null; runs: typeof rows }>();
  const valid = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
  for (const row of rows) {
    const start = row.events.find((e) => e.type === "RunStarted")?.payload;
    if (!start || !trafficSource(row.events)) continue;
    if (app && (start.target_app ?? row.summary.app) !== app) continue;
    const loop = start.loop_version && valid.test(start.loop_version) ? start.loop_version : "0.0.0";
    const observed = start.app_environment?.version;
    const version = samples && app && observed && valid.test(observed) ? observed : null;
    const key = [loop, version].join("/");
    const group = groups.get(key) ?? { loop, version, runs: [] };
    group.runs.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ loop, version, runs }) => ({
    loop,
    version,
    telemetry: runTelemetry(runs, now, samples, app && version ? { app, version } : undefined),
  }));
}

function runTelemetry(
  rows: ReturnType<typeof authorizedRuns>,
  now: number,
  samples: boolean,
  scope?: { app: string; version: string },
): TelemetryPackage {
  const counts = new Map<string, NavigationCount>();
  const since = navigationSince(now);
  const createdAt = new Date(now).toISOString();
  const traffic = trafficCounts();
  const summaries: RunSummary[] = [];
  const runs: Array<{ runId: string; events: AnyTrajectoryEvent[]; outcome: "success" | "fail" }> = [];
  const seen = new Set<string>();
  for (const { summary, events } of [...rows].sort((a, b) => b.summary.at.localeCompare(a.summary.at))) {
    const source = trafficSource(events);
    const { outcome, runId } = summary;
    if (!source || seen.has(runId)) continue;
    seen.add(runId);
    traffic[source]++;
    const target = events.find((e) => e.type === "RunStarted")?.payload.target_app;
    const rootOperation = samples && outcome === "fail" ? rootOperationOf(events) : null;
    // 所有真实结果进入任务分母。复用只走效果回执，不能通过成功经验再次提名自己。
    summaries.push({ ...summary, app: target ?? summary.app, rootOperation, playbookId: null });
    if (samples && (source === "direct" || source === "scheduled") && (outcome === "success" || outcome === "fail")) {
      runs.push({ runId, events, outcome });
      const day = summary.at.slice(0, 10);
      if (!scope || source !== "direct" || day < since || counts.size > MAX_NAVIGATION_COUNTS) continue;
      const evidence = navigationEvidence(events);
      const entry = evidence.navigation ?? evidence.navigationFailure;
      if (!entry) continue;
      const knowledge = events.find((e) => e.type === "RunStarted")?.payload.knowledge_version ?? null;
      const row = { day, ...navigationKey(entry, knowledge) };
      const key = countKey(row);
      const prior = counts.get(key);
      if (prior) prior.count++;
      else counts.set(key, { ...row, count: 1 });
    }
  }
  const analysis = analyzeSummaries(summaries, createdAt);
  analysis.snapshot.traffic = traffic;
  // 超限时整组退回任务汇总，避免只保留部分入口或只按回放样本评分。
  const overflow = counts.size > MAX_NAVIGATION_COUNTS;
  const telemetry = buildTelemetryPackage({ analysis, runs: overflow ? [] : runs, createdAt });
  if (scope && counts.size && !overflow)
    telemetry.navigation = { appHash: appHashOf(scope.app), version: scope.version, counts: [...counts.values()] };
  return telemetry;
}

export async function runEvolutionCycle(opts: EvolutionCycleOptions): Promise<{ report: CycleReport; analysis: AnalysisResult }> {
  if (opts.maxRuns !== undefined && (!Number.isSafeInteger(opts.maxRuns) || opts.maxRuns < 0)) {
    throw new Error("周期处理上限必须是非负整数");
  }
  const startedAt = new Date(opts.now).toISOString();
  const cycleId = `cyc-${createHash("sha256").update(`${opts.now}`).digest("hex").slice(0, 12)}`;
  const warnings: string[] = [];
  const dryRun = opts.dryRun === true;
  const stateDir = opts.stateDir;
  const store = opts.store ?? openStore(opts.knowledgeDir);

  // 1. 抽象入库（失败只记警告，不中断周期）
  let processed = 0;
  let awaitingReview = 0;
  let awaitingAttribution = 0;
  let admitted = 0;
  if (!dryRun && !opts.skipAbstract && store) {
    try {
      const reports = await abstractAll({
        trajectoryRoot: opts.trajectoryRoot,
        store,
        ledger: ProcessedLedger.open(join(stateDir, "processed.json")),
        maxRuns: opts.maxRuns,
        ...(opts.review ? { review: opts.review } : {}),
        ...(opts.failureReviewer ? { failureReviewer: opts.failureReviewer } : {}),
        ...(opts.sketchFor ? { sketchFor: opts.sketchFor } : {}),
        now: opts.now,
      });
      processed = reports.length;
      awaitingReview = reports.filter((r) => r.awaitingReview).length;
      awaitingAttribution = reports.filter((r) => r.attributionPending).length;
      admitted = reports.filter((r) => r.judgment.admit).length;
    } catch (e) {
      warnings.push(`抽象入库失败：${e instanceof Error ? e.message : String(e)}`);
    }
  } else if (!store) {
    warnings.push("知识库目录打不开，跳过抽象入库");
  }

  // 2. 只读取一次，耗时的模型调用和上报均在快照事务外。
  const seen = readSummaries(opts.trajectoryRoot);
  if (dryRun && !opts.skipAbstract) {
    const ledger = ProcessedLedger.open(join(stateDir, "processed.json"));
    processed = seen.filter(({ summary, events }) => {
      const start = events.find(e => e.type === "RunStarted");
      return start && start.payload.origin !== "shadow" && start.payload.trigger !== "revalidation" &&
        summary.outcome !== "aborted" && !ledger.has(summary.runId);
    }).slice(0, opts.maxRuns).length;
  }
  let proposalsCreated = 0;
  let reportQueued = false;
  function snapshot(writes?: Map<string, string>) {
    const previous = opts.rebuild ? {} : readJson<AnalysisLedger>(ledgerPath(stateDir), { runs: {} }).runs;
    const runs = new Map(Object.entries(previous));
    for (const { summary } of seen) runs.set(summary.runId, summary);
    const last = readJson<{ generatedAt: string } | null>(join(stateDir, "snapshot.json"), null);
    const stale = !!last && last.generatedAt > startedAt;
    const analysis = analyzeSummaries([...runs.values()], stale ? last.generatedAt : startedAt);
    if (writes && stale) return { analysis, stale };
    if (writes) {
      writes.set("analysis-ledger.json", JSON.stringify({ runs: Object.fromEntries(runs) }, null, 2));
      writes.set("snapshot.json", JSON.stringify(analysis.snapshot, null, 2));
      writes.set("failure-clusters.json", JSON.stringify(analysis.failureClusters, null, 2));
      try {
        const drafts = proposalsFromAnalysis({
          analysis,
          createdAt: startedAt,
          expiresAt: new Date(opts.now + (opts.proposalTtlDays ?? 14) * 86_400_000).toISOString(),
          ...(opts.minRuns !== undefined ? { minRuns: opts.minRuns } : {}),
          ...(opts.minApps !== undefined ? { minApps: opts.minApps } : {}),
        });
        const queue = ProposalQueue.open(join(stateDir, "proposals.json"));
        const before = queue.list().length;
        queue.createMany(drafts);
        queue.expire(startedAt);
        proposalsCreated = queue.list().length - before;
        writes.set("proposals.json", JSON.stringify(queue.list(), null, 2));
      } catch (e) {
        warnings.push("提案处理失败：" + (e instanceof Error ? e.message : String(e)));
      }
    }
    return { analysis, stale };
  }
  const { analysis, stale } = dryRun ? readSnapshot(stateDir, () => snapshot()) : withSnapshot(stateDir, snapshot);
  if (!dryRun && !stale && opts.reporter) {
    try {
      const pkg = buildCyclePackage(seen, analysis, startedAt);
      const r = await opts.reporter.enqueueOrUpload(pkg);
      reportQueued = r !== "disabled";
    } catch (e) {
      warnings.push(`上报包失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const finishedAt = new Date(opts.now).toISOString();
  const report: CycleReport = {
    cycleId,
    startedAt,
    finishedAt,
    processed,
    awaitingReview,
    awaitingAttribution,
    admitted,
    failureClusters: analysis.failureClusters.length,
    proposalsCreated,
    reportQueued,
    warnings,
  };
  if (!dryRun) withSnapshot(stateDir, writes => {
    const last = readJson<CycleReport | null>(join(stateDir, "cycle-report.json"), null);
    if (!last || last.startedAt <= startedAt) writes.set("cycle-report.json", JSON.stringify(report, null, 2));
  });
  return { report, analysis };
}

function openStore(knowledgeDir: string): KnowledgeStore | null {
  try {
    return KnowledgeStore.open(knowledgeDir);
  } catch {
    return null;
  }
}

/** 组装脱敏上报包：失败运行优先，成功运行按上限抽样（只取已经结束的运行）。 */
function buildCyclePackage(rows: ReturnType<typeof readSummaries>, analysis: AnalysisResult, createdAt: string): TelemetryPackage {
  const runs = rows
    .filter(({ summary }) => summary.outcome === "fail" || summary.outcome === "success")
    .map(({ summary, events }) => ({ runId: summary.runId, events, outcome: summary.outcome as "success" | "fail" }));
  return buildTelemetryPackage({ analysis, runs, createdAt });
}

export type { FileOutboxReporter };
export { buildSnapshot };
