import { shortHash, type BuiltinBundle } from "./protocol.ts";
import type { CloudStore } from "./store.ts";
import { belowThreshold, type AggregateResult } from "./aggregate.ts";
import { type Effect, effectKey, searchProfiles } from "../../engine/src/feedback/effect.ts";
import { compare, validateEvaluation, type Evaluation } from "./evaluation.ts";

export type Role = "viewer" | "reviewer" | "publisher";
export type Member = { name: string; role: Role };
export type Stage = "pending" | "evidence" | "rejected" | "approved" | "internal" | "live" | "paused" | "withdrawn";
export type Release = {
  bundleId: string;
  revision: number;
  stage: Stage;
  percent: number;
  at: string;
  baseline?: Record<string, import("./store.ts").Usage>;
  baselineSince?: Record<string, number>;
  evidence?: string;
  reviewer?: string;
  reportId?: string;
  published?: boolean;
  pauseReason?: string;
  pausedHealth?: ReturnType<typeof rolloutHealth>;
  thresholds?: RolloutThresholds;
  /** 全量阶段没有未领包人群，沿用最后一次扩量前冻结的同环境对照。 */
  fullBaseline?: { revision: number; minInstalls?: number; groups: ReturnType<typeof compareCohorts> };
};
export interface ReleaseAction {
  bundleId: string;
  revision: number;
  action: "evaluate" | "approve" | "reject" | "evidence" | "publish" | "expand" | "pause" | "resume" | "withdraw";
  report?: Evaluation;
  evidence?: string;
}
interface RolloutThresholds {
  requireBaseline?: boolean;
  minInstalls: number;
  observationMs: number;
  minSuccessRate: number;
  maxCostIncrease: number;
  baselineCostMicros?: number;
  baselineSuccessRate?: number;
  maxSuccessDrop?: number;
}
const percentages = [1, 10, 50, 100] as const;
type RolloutStage = "internal" | (typeof percentages)[number];
export interface RolloutPolicy extends RolloutThresholds {
  internal: string[];
  internalControl?: string[];
  stages?: Partial<Record<RolloutStage, Partial<Omit<RolloutThresholds, "requireBaseline">>>>;
}
export const DEFAULT_ROLLOUT: RolloutPolicy = {
  internal: [],
  minInstalls: 20,
  observationMs: 86_400_000,
  minSuccessRate: 0.95,
  maxCostIncrease: 0.1,
};

function thresholdsFor(policy: RolloutPolicy, percent: number): RolloutThresholds {
  const stage = percentages.find((value) => value === percent) ?? "internal";
  const {
    requireBaseline,
    minInstalls,
    observationMs,
    minSuccessRate,
    maxCostIncrease,
    baselineCostMicros,
    baselineSuccessRate,
    maxSuccessDrop,
  } = policy;
  return {
    requireBaseline,
    minInstalls,
    observationMs,
    minSuccessRate,
    maxCostIncrease,
    baselineCostMicros,
    baselineSuccessRate,
    maxSuccessDrop,
    ...policy.stages?.[stage],
  };
}

function validThresholds(t: RolloutThresholds) {
  return (
    Number.isSafeInteger(t.minInstalls) &&
    t.minInstalls >= 1 &&
    Number.isSafeInteger(t.observationMs) &&
    t.observationMs >= 0 &&
    Number.isFinite(t.minSuccessRate) &&
    t.minSuccessRate > 0 &&
    t.minSuccessRate <= 1 &&
    Number.isFinite(t.maxCostIncrease) &&
    t.maxCostIncrease >= 0 &&
    [t.baselineSuccessRate, t.maxSuccessDrop].every(
      (n) => n === undefined || (Number.isFinite(n) && n >= 0 && n <= 1),
    ) &&
    (t.maxSuccessDrop === undefined || t.baselineSuccessRate !== undefined || t.requireBaseline === true) &&
    (t.baselineCostMicros === undefined || (Number.isSafeInteger(t.baselineCostMicros) && t.baselineCostMicros >= 0))
  );
}

export function validRollout(policy: RolloutPolicy): boolean {
  if (!validThresholds(policy)) return false;
  if (policy.stages === undefined) return true;
  if (!policy.stages || typeof policy.stages !== "object" || Array.isArray(policy.stages)) return false;
  const fields = [
    "minInstalls",
    "observationMs",
    "minSuccessRate",
    "maxSuccessDrop",
    "maxCostIncrease",
    "baselineCostMicros",
    "baselineSuccessRate",
  ];
  return Object.entries(policy.stages).every(
    ([stage, values]) =>
      (stage === "internal" || percentages.some((n) => String(n) === stage)) &&
      !!values &&
      typeof values === "object" &&
      !Array.isArray(values) &&
      Object.keys(values).every((key) => fields.includes(key)) &&
      validThresholds({ ...policy, ...values }),
  );
}

function activeThresholds(release: Release, policy: RolloutPolicy) {
  const thresholds = release.thresholds ?? thresholdsFor(policy, release.percent);
  // 迁移到生产网关后，历史批次同样需要同环境对照。
  return { ...thresholds, requireBaseline: !!(policy.requireBaseline || thresholds.requireBaseline) };
}

export function initialRelease(bundle: BuiltinBundle): Release {
  return { bundleId: bundle.bundleId, revision: 0, stage: "pending", percent: 0, at: bundle.issuedAt };
}

export function inCohort(release: Release, installation: string, policy: RolloutPolicy): boolean {
  if (release.stage === "internal") return policy.internal.includes(installation);
  if (release.stage !== "live") return false;
  return policy.internal.includes(installation) || parseInt(shortHash(release.bundleId + ":" + installation, 8), 16) % 100 < release.percent;
}

export function releaseEffects(store: CloudStore, bundleId: string) {
  const records = store.receipts().filter((r) => r.bundleId === bundleId && r.effect && r.arm);
  const groups = new Map<string, Effect & { arm: string; installs: number }>();
  for (const record of records) {
    const e = record.effect!;
    const key = effectKey(e) + "/" + record.arm;
    const totals = groups.get(key);
    if (!totals) {
      groups.set(key, { ...e, arm: record.arm!, installs: 1 });
      continue;
    }
    totals.installs++;
    for (const field of [
      "eligible",
      "hit",
      "independent",
      "verified",
      "fallback",
      "human",
      "aborted",
      "environment",
      "decisions",
      "reviews",
      "screenshots",
      "steps",
      "tokens",
      "costMicros",
      "priced",
      "durationMs",
    ] as const)
      totals[field] += e[field];
  }
  return [...groups.values()].sort(
    (a, b) => b.revision - a.revision || effectKey(a).localeCompare(effectKey(b)) || a.arm.localeCompare(b.arm),
  );
}

export function releaseMetrics(store: CloudStore, release: Release, since = "") {
  const receipts = store.receipts().filter(r => r.bundleId === release.bundleId && r.at >= since);
  const count = (...events: string[]) => new Set(receipts.filter(r => events.includes(r.status)).map(r => r.installationId)).size;
  const observed = receipts.flatMap(r => {
    if (r.status !== "usage" || !r.counters) return [];
    const previous = since && (!release.baselineSince || release.baselineSince[r.installationId] === r.sinceMs)
      ? release.baseline?.[r.installationId] : undefined;
    const current = { ...r.counters };
    if (previous) {
      for (const key of Object.keys(current) as Array<keyof typeof current>) current[key] -= previous[key];
      if (Object.values(current).some(n => n < 0)) return [];
    }
    return current.success + current.failed + current.fallback ? [current] : [];
  });
  const sum = (key: keyof typeof observed[number]) => observed.reduce((total, r) => total + r[key], 0);
  const runs = sum("success") + sum("failed") + sum("fallback");
  return {
    available: count("available"),
    downloaded: count("installed", "rejected"), installed: count("installed"), rejected: count("rejected"), verified: sum("verified"),
    used: observed.length, success: sum("success"), fallback: sum("fallback"), failed: sum("failed"),
    reverted: count("reverted"), incident: sum("incident"), runs, priced: sum("priced"),
    averageCostMicros: sum("priced") ? sum("costMicros") / sum("priced") : null,
    averageDecisions: runs ? sum("decisions") / runs : null, averageMs: runs ? sum("durationMs") / runs : null,
  };
}

/** 导航包按签发批次汇总所有符合条件的更新组任务。旧格式包没有分组，仍使用执行回执差量。 */
function stageMetrics(store: CloudStore, release: Release) {
  const usage = releaseMetrics(store, release, release.at);
  const bundle = store.bundle(release.bundleId)?.bundle;
  if (!bundle?.candidates.some(c => c.navigation)) return { ...usage, basis: "usage" as const };

  const installs = new Set<string>();
  let runs = 0, success = 0, verified = 0, fallback = 0, priced = 0, cost = 0, decisions = 0, ms = 0;
  for (const row of store.receipts()) {
    const effect = row.effect;
    if (row.bundleId !== release.bundleId || row.arm !== "update" || effect?.revision !== release.revision) continue;
    installs.add(row.installationId);
    runs += effect.eligible;
    success += effect.independent;
    verified += effect.verified;
    fallback += effect.fallback;
    priced += effect.priced;
    cost += effect.costMicros;
    decisions += effect.decisions;
    ms += effect.durationMs;
  }
  return {
    ...usage,
    basis: "eligible" as const,
    used: installs.size, runs, success, verified, fallback, failed: runs - verified, priced,
    averageCostMicros: priced ? cost / priced : null,
    averageDecisions: runs ? decisions / runs : null,
    averageMs: runs ? ms / runs : null,
  };
}

/** 同一包、同一批次的对照只比较整项通过率和费用。对照没有公共入口，不能比较命中率。 */
interface ArmMetrics { installs: number; runs: number; rate: number; independent: number; cost: number | null }
interface CohortComparison {
  version: string;
  layout: string;
  language: string;
  control: ArmMetrics | null;
  update: ArmMetrics | null;
  reason: string | null;
  enough: boolean;
  priced: boolean;
}
function compareCohorts(store: CloudStore, release: Release, policy: RolloutThresholds): CohortComparison[] {
  const bundle = store.bundle(release.bundleId)?.bundle;
  const profiles = searchProfiles(bundle?.candidates ?? []);
  const records = releaseEffects(store, release.bundleId).filter(e => e.revision === release.revision);
  return profiles.map(profile => {
    const key = effectKey({ ...profile, revision: release.revision });
    const arm = (name: "control" | "update") => {
      const row = records.find(e => e.arm === name && effectKey(e) === key);
      if (!row) return null;
      return {
        installs: row.installs,
        runs: row.eligible,
        rate: row.verified / row.eligible,
        independent: row.independent / row.eligible,
        cost: row.eligible === row.priced ? row.costMicros / row.eligible : null,
      };
    };
    const frozen = release.percent === 100 && release.fullBaseline?.groups.find(g =>
      g.version === profile.version && g.layout === profile.layout && g.language === profile.language);
    const control = frozen ? frozen.control : arm("control");
    const update = arm("update");
    let reason: string | null = null;
    const controlMin = release.fullBaseline?.minInstalls ?? policy.minInstalls;
    const enough = !!update && !!control && update.installs >= policy.minInstalls && control.installs >= controlMin;
    if (update && control && enough) {
      if (belowThreshold(update.independent, policy.minSuccessRate)) reason = "分组独立成功率低于要求";
      else if (belowThreshold(update.rate + (policy.maxSuccessDrop ?? 0), control.rate)) reason = frozen ? "任务通过率低于全量前对照" : "任务通过率低于同批对照";
      else if (control.cost !== null && update.cost !== null && belowThreshold(control.cost * (1 + policy.maxCostIncrease), update.cost))
        reason = frozen ? "平均费用超过全量前对照" : "平均费用超过同批对照";
    }
    return { ...profile, control, update, reason, enough, priced: update?.cost != null && control?.cost != null };
  });
}

export function rolloutHealth(store: CloudStore, release: Release, now: number, plan: RolloutPolicy) {
  const policy = activeThresholds(release, plan);
  const metrics = stageMetrics(store, release);
  const observed = now - Date.parse(release.at) >= policy.observationMs;
  const cohorts = policy.requireBaseline ? compareCohorts(store, release, policy) : [];
  const missingBaseline = !!policy.requireBaseline && (!cohorts.length || cohorts.some(c => !c.enough));
  const enough = observed && metrics.used >= policy.minInstalls && metrics.runs > 0;
  const floor = Math.max(policy.minSuccessRate, (policy.baselineSuccessRate ?? 0) - (policy.maxSuccessDrop ?? 0));
  const rate = metrics.runs ? metrics.success / metrics.runs : null;
  const missingPrice = (policy.baselineCostMicros !== undefined && metrics.priced !== metrics.runs) ||
    cohorts.some(c => c.enough && !c.priced);
  let reason: string | null = observed ? cohorts.find(c => c.reason)?.reason ?? null : null;
  if (enough && rate !== null && belowThreshold(rate, floor)) reason = "独立成功率低于要求";
  else if (enough && !missingPrice && policy.baselineCostMicros !== undefined && metrics.averageCostMicros !== null &&
    belowThreshold(policy.baselineCostMicros * (1 + policy.maxCostIncrease), metrics.averageCostMicros)) reason = "平均费用超过要求";
  return { metrics, enough, rate, floor, missingPrice, missingBaseline, reason, cohorts, observed,
    observationMs: policy.observationMs, observationEndsAt: Date.parse(release.at) + policy.observationMs,
    controlMinInstalls: release.fullBaseline?.minInstalls ?? policy.minInstalls,
    maxCostIncrease: policy.requireBaseline || policy.baselineCostMicros !== undefined ? policy.maxCostIncrease : null,
    maxSuccessDrop: policy.requireBaseline ? policy.maxSuccessDrop ?? 0 : null,
    minInstalls: policy.minInstalls, revision: release.revision, controlRevision: release.fullBaseline?.revision ?? release.revision };
}

export function pauseIfRegressed(store: CloudStore, release: Release, now: number, policy: RolloutPolicy) {
  if (release.stage !== "internal" && release.stage !== "live") return;
  if (now - Date.parse(release.at) < activeThresholds(release, policy).observationMs) return;
  const { reason } = rolloutHealth(store, release, now, policy);
  if (!reason) return;
  releaseDecision(store, { action: "pause", bundleId: release.bundleId, revision: release.revision },
    { role: "publisher", name: "自动暂停 · " + reason }, now, policy);
}

export function releaseDecision(store: CloudStore, op: ReleaseAction, actor: Member, now: number, policy: RolloutPolicy) {
  const bundle = store.bundle(op.bundleId)?.bundle;
  if (!bundle) return { error: "找不到发布包", status: 404 };
  const current = store.release(op.bundleId) ?? initialRelease(bundle);
  const review = ["evaluate", "approve", "reject", "evidence"].includes(op.action);
  if (actor.role !== (review ? "reviewer" : "publisher")) return { error: "当前成员没有操作权限", status: 403 };
  if (op.revision !== current.revision) return { error: "版本已变化，请刷新后核对", status: 409 };
  if (Date.parse(bundle.expiresAt) <= now && op.action !== "withdraw") return { error: "发布包已过期", status: 409 };
  const next: Release = { ...current, revision: current.revision + 1, at: new Date(now).toISOString() };
  const invalid = { error: "当前阶段无法执行此操作", status: 409 };
  let comparison: ReturnType<typeof compareCohorts> | undefined;
  const needsReport = bundle.candidates.some(c => c.navigation);
  if (needsReport && ["approve", "publish", "expand", "resume"].includes(op.action)) {
    const latest = store.latestAggregate() as AggregateResult | null;
    if (bundle.candidates.some(c => c.navigation && !latest?.skills.some(s => s.id === c.id && s.status === "candidate"))) {
      return { status: 409, error: "最新样本对导航入口的支持不足，请复核反例并补充证据" };
    }
  }
  if ((needsReport || current.reportId) && ["approve", "publish", "expand", "resume"].includes(op.action)) {
    const report = current.reportId && store.evaluation(current.reportId);
    if (!report || !validateEvaluation(report, bundle) || !compare(report, bundle).passed) {
      return { status: 409, error: "需要匹配当前包、通过守卫回归且有配对收益的评测报告" };
    }
    if (op.action === "expand" && (report.mode !== "device" || report.pairs.length < 2)) {
      return { status: 409, error: "扩大灰度前需通过重复真机配对评测" };
    }
  }
  switch (op.action) {
    case "evaluate": {
      if (!["pending", "evidence", "internal"].includes(current.stage)) return invalid;
      if (!validateEvaluation(op.report, bundle)) return { status: 400, error: "报告与当前包不匹配、数据不完整或包含未允许的字段" };
      if (store.evaluation(op.report.reportId)) return { status: 409, error: "评测编号已登记，请使用新的报告编号" };
      store.saveEvaluation(op.report);
      next.reportId = op.report.reportId;
      if (current.stage === "internal") {
        next.published = true;
        next.stage = "pending";
        delete next.reviewer;
        delete next.evidence;
        next.percent = 0;
      }
      break;
    }
    case "evidence":
    case "reject":
    case "approve": {
      if (!["pending", "evidence"].includes(current.stage)) return invalid;
      if (typeof op.evidence !== "string" || !/^[a-zA-Z0-9._-]{3,100}$/.test(op.evidence)) return { error: "请填写评测或审核记录编号", status: 400 };
      next.evidence = op.evidence;
      next.reviewer = actor.name;
      next.stage = op.action === "approve" ? "approved" : op.action === "reject" ? "rejected" : "evidence";
      break;
    }
    case "publish":
      if (current.stage !== "approved" || !policy.internal.length || current.reviewer === actor.name) return invalid;
      next.published = true;
      next.stage = "internal";
      break;
    case "expand": {
      if (!["live", "internal"].includes(current.stage) || current.percent >= 100) return invalid;
      const health = rolloutHealth(store, current, now, policy);
      if (health.reason || health.missingPrice) return { status: 409, error: health.reason ?? "费用数据缺失" };
      if (health.missingBaseline) return { status: 409, error: "缺少同批次、同环境的独立对照样本" };
      if (!health.enough || health.metrics.incident) {
        return { status: 409, error: "观察时间、独立使用数或成功率未达到灰度要求" };
      }
      if (health.cohorts.length) comparison = health.cohorts;
      next.stage = "live";
      next.percent = percentages.find(n => n > current.percent)!;
      if (next.percent === 100 && comparison) next.fullBaseline = { revision: current.revision, minInstalls: health.minInstalls, groups: comparison };
      break;
    }
    case "pause":
      if (!["live", "internal"].includes(current.stage)) return invalid;
      next.stage = "paused";
      next.pauseReason = actor.name;
      next.pausedHealth = rolloutHealth(store, current, now, policy);
      break;
    case "resume":
      if (current.stage !== "paused") return invalid;
      next.stage = current.percent ? "live" : "internal";
      delete next.pauseReason;
      delete next.pausedHealth;
      break;
    case "withdraw":
      if (current.stage === "withdrawn" || (!current.published && !["live", "internal", "paused"].includes(current.stage))) return invalid;
      next.stage = "withdrawn";
      break;
    default: return invalid;
  }
  if (next.stage === "live" || next.stage === "internal") {
    next.thresholds = thresholdsFor(policy, next.percent);
    const prior = store.receipts().filter(r => r.bundleId === next.bundleId && r.status === "usage" && r.counters);
    next.baseline = Object.fromEntries(prior.map(r => [r.installationId, r.counters!]));
    next.baselineSince = Object.fromEntries(prior.map(r => [r.installationId, r.sinceMs ?? 0]));
  }
  store.saveRelease(next);
  store.audit({ at: next.at, kind: "release", bundleId: op.bundleId,
    detail: { actor: actor.name, action: op.action, revision: next.revision, stage: next.stage, percent: next.percent,
      evidence: next.evidence, reportId: next.reportId, thresholds: next.thresholds,
      ...(comparison ? { comparison, fromRevision: current.revision } : {}) } });
  const { baseline: _baseline, baselineSince: _since, ...publicRelease } = next;
  return { status: 200, release: publicRelease };
}
