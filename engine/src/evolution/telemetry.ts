import { createHash } from "node:crypto";
import type { AnyTrajectoryEvent, FailureTag, ReplayRef } from "../trajectory/events.ts";
import { SYSTEM_PACKAGES } from "../device/popups.ts";

/**
 * 进化周期数据模型（12-15 计划 Task 1）：从轨迹里只提取结构化聚合事实，供周期快照与脱敏外发使用。
 * 禁止把任务原文、输入文字、控件文字、动作参数（args）、截图引用放进 RunSummary——
 * 这些自由文本只留给本地失败研究，不进入统计与出站包。
 */

export interface RunSummary {
  /** 仅分析账本保存。外发快照继续从白名单字段构造。 */
  usage?: RunUsage;
  runId: string;
  /** 作用域键：账号 ID 已哈希，快照不会成为账号索引。 */
  scopeKey: string;
  app: string | null;
  mode: "learning" | "execution" | null;
  playbookId: string | null;
  outcome: "success" | "fail" | "partial" | "aborted";
  failureTag: FailureTag | null;
  rootOperation?: string | null;
  modelCalls: number;
  modelTimeouts: number;
  actionCount: number;
  actionFailures: number;
  guardBlocks: number;
  assistance: { security: number; knowledge: number; clarify: number };
  cost: number;
  steps: number;
  changedActions: number;
  at: string;
}

interface RunUsage {
  durationMs: number | null;
  screenshots: number;
  decisionCalls: number;
  reviewCalls: number;
  retries: number;
  tokens: { input: number; output: number };
  missingCost: boolean;
  verification: "passed" | "failed" | "unknown";
  human: boolean;
  uncertain: boolean;
  replays: Array<{
    kind: ReplayRef["kind"];
    id: string;
    version: string;
    bundleId?: string;
    recommended: boolean;
    attempted: number;
    completed: number;
    expected: number;
    deviationAt?: number;
    modelFallback?: boolean;
    incident?: "unexpected_commit" | "duplicate_write" | "cross_app";
    independent: boolean;
  }>;
}

function runUsage(events: readonly AnyTrajectoryEvent[]): RunUsage {
  const start = events.find(e => e.type === "RunStarted");
  const end = events.find(e => e.type === "RunFinished");
  const duration = Date.parse(end?.ts ?? "") - Date.parse(start?.ts ?? "");
  const usage: RunUsage = {
    durationMs: Number.isFinite(duration) && duration >= 0 ? duration : null,
    screenshots: 0, decisionCalls: 0, reviewCalls: 0, retries: 0, tokens: { input: 0, output: 0 },
    missingCost: false, verification: end?.payload.verification ?? "unknown", human: false, uncertain: false, replays: [],
  };
  type Entry = RunUsage["replays"][number];
  const byVersion = new Map<string, Entry>();
  function entry(ref: ReplayRef): Entry {
    const key = JSON.stringify([ref.kind, ref.id, ref.version]);
    let item = byVersion.get(key);
    if (!item) {
      item = { kind: ref.kind, id: ref.id, version: ref.version, recommended: false, attempted: 0,
        completed: 0, expected: ref.total, independent: false };
      byVersion.set(key, item);
    }
    if (ref.bundle_id) item.bundleId = ref.bundle_id;
    if (ref.total) item.expected = ref.total;
    return item;
  }
  for (const skill of start?.payload.recommended_skills ?? []) {
    entry({ kind: "skill", id: skill.skill_id, version: skill.version, step: 0, total: 0 }).recommended = true;
  }
  const requests = new Map<string, { item: Entry; primitive: string; step: number }>();
  const dispatched = new Map<string, Entry>();
  const deviations = new Set<Entry>();
  const writes = new Set<string>();
  let landing: Entry | undefined;
  for (const event of events) {
    switch (event.type) {
      case "ObservationTaken":
        if (event.payload.frame) usage.screenshots++;
        if (landing && start?.payload.target_app && event.payload.package && event.payload.package !== start.payload.target_app &&
            !SYSTEM_PACKAGES.has(event.payload.package)) landing.incident = "cross_app";
        landing = undefined;
        break;
      case "ModelCalled":
        if (["execution_decision", "advisor", "fallback"].includes(event.payload.role)) {
          usage.decisionCalls++;
          for (const item of deviations) item.modelFallback = true;
          deviations.clear();
        }
        if (event.payload.role === "judging") usage.reviewCalls++;
        usage.tokens.input += event.payload.tokens?.input ?? 0;
        usage.tokens.output += event.payload.tokens?.output ?? 0;
        usage.retries += Math.max(0, (event.payload.attempts ?? 1) - 1);
        if (!event.payload.cost || event.payload.incomplete_usage) usage.missingCost = true;
        break;
      case "TakeoverStarted":
      case "HumanActionObserved":
      case "AssistanceRequested":
        usage.human = true;
        landing = undefined;
        break;
      case "ActionRequested": {
        landing = undefined;
        const ref = event.payload.replay;
        if (!ref || requests.has(event.event_id)) break;
        const item = entry(ref);
        item.attempted++;
        requests.set(event.event_id, { item, primitive: event.payload.primitive, step: ref.step });
        break;
      }
      case "ActionExecuted": {
        const id = event.causation_id;
        const request = id && requests.get(id);
        if (request && event.payload.ok) {
          const { item, primitive, step } = request;
          item.completed++;
          if (item.bundleId && id) {
            dispatched.set(id, item);
            landing = item;
            if (["act.input", "act.clear_input", "act.key"].includes(primitive)) {
              const key = JSON.stringify([item.bundleId, item.id, step]);
              item.incident = writes.has(key) ? "duplicate_write" : "unexpected_commit";
              writes.add(key);
            }
          }
        }
        if (id) requests.delete(id);
        if (event.payload.outcome_unknown) usage.uncertain = true;
        break;
      }
      case "CompensationExecuted":
        if (event.payload.outcome_unknown) usage.uncertain = true;
        break;
      case "LeakDetected": {
        const owner = dispatched.get(event.payload.action_event_id);
        if (owner) owner.incident = "unexpected_commit";
        break;
      }
      case "TakeoverEnded":
      case "RunInterrupted":
        landing = undefined;
        break;
      case "Escalated":
        if (event.payload.replay) {
          const item = entry(event.payload.replay);
          item.deviationAt = event.payload.replay.step;
          deviations.add(item);
        }
        break;
    }
  }
  usage.replays = [...byVersion.values()];
  for (const item of usage.replays) {
    item.independent = item.expected > 0 && item.attempted === item.expected && item.completed === item.expected &&
      item.deviationAt === undefined && !item.incident && !usage.human && !usage.uncertain && end?.payload.outcome === "success";
  }
  return usage;
}

export interface SuccessExperience {
  key: string;
  app: string;
  playbookId: string | null;
  runs: number;
  successRate: number;
  modelCallsAvg: number;
  actionCountAvg: number;
  /** 最多 20 个证据 runId。 */
  evidenceRunIds: string[];
}

export interface EvolutionSnapshot {
  navigationCounts?: import("../feedback/navigation-counts.ts").NavigationCount[];
  traffic?: import("../feedback/traffic.ts").Traffic;
  schema: 1;
  generatedAt: string;
  window: { from: string | null; to: string | null };
  runs: number;
  success: number;
  failure: number;
  partial: number;
  aborted: number;
  byFailureTag: Partial<Record<FailureTag, number>>;
  byApp: Record<string, { runs: number; success: number; failure: number }>;
  model: { calls: number; timeouts: number; cost: number };
  actions: { total: number; failed: number; guardBlocks: number; changed: number };
  assistance: { security: number; knowledge: number; clarify: number };
  successExperiences: SuccessExperience[];
}

const MAX_EVIDENCE_RUN_IDS = 20;

function scopeKeyOf(events: readonly AnyTrajectoryEvent[]): string {
  const scope = events[0]?.scope;
  if (!scope) return "unknown";
  if (scope.kind === "account") return `account:${createHash("sha256").update(scope.account_id).digest("hex").slice(0, 12)}`;
  return scope.kind;
}

/** 一次运行的摘要；缺少 RunFinished（还没结束）返回 null，不计入成功或失败。 */
export function summarizeRun(input: { runId: string; events: readonly AnyTrajectoryEvent[] }): RunSummary | null {
  const { runId, events } = input;
  const finished = [...events].reverse().find((e) => e.type === "RunFinished");
  if (!finished || finished.type !== "RunFinished") return null;
  const started = events.find((e) => e.type === "RunStarted");
  const startPayload = started && started.type === "RunStarted" ? started.payload : null;

  let app: string | null = null;
  let modelCalls = 0;
  let modelTimeouts = 0;
  let actionCount = 0;
  let executedSteps = 0;
  let actionFailures = 0;
  let changedActions = 0;
  let guardBlocks = 0;
  const assistance = { security: 0, knowledge: 0, clarify: 0 };
  for (const e of events) {
    switch (e.type) {
      case "ObservationTaken":
        if (!app && e.payload.package) app = e.payload.package;
        break;
      case "ModelCalled":
        modelCalls++;
        if (e.payload.timed_out) modelTimeouts++;
        break;
      case "ActionRequested":
        actionCount++;
        break;
      case "ActionExecuted":
        executedSteps++;
        if (!e.payload.ok) actionFailures++;
        if (e.payload.screen_changed) changedActions++;
        break;
      case "GuardDecided":
        if (e.payload.verdict !== "allow") guardBlocks++;
        break;
      case "AssistanceRequested": {
        const kind = e.payload.kind;
        if (kind === "security" || kind === "knowledge" || kind === "clarify") assistance[kind]++;
        break;
      }
      default:
        break;
    }
  }
  const fin = finished.payload;
  return {
    runId,
    usage: runUsage(events),
    scopeKey: scopeKeyOf(events),
    app,
    mode: startPayload?.mode ?? null,
    playbookId: startPayload?.playbook_id ?? null,
    outcome: fin.outcome,
    failureTag: fin.prelim_failure_tag ?? null,
    modelCalls,
    modelTimeouts,
    actionCount,
    actionFailures,
    guardBlocks,
    assistance,
    cost: fin.cost,
    // 旧轨迹曾把最后一个事件的序号写入 steps。只有摘要缺少事件明细时沿用记录值。
    steps: events.length === 1 ? fin.steps : executedSteps,
    changedActions,
    at: finished.ts,
  };
}

/** 同一 runId 只保留一份摘要（后到的覆盖先到的）。 */
export function dedupeSummaries(summaries: readonly RunSummary[]): RunSummary[] {
  const byRun = new Map<string, RunSummary>();
  for (const s of summaries) byRun.set(s.runId, s);
  return [...byRun.values()];
}

function experienceKey(s: RunSummary): string {
  return `${s.app ?? "?"}|${s.playbookId ?? "none"}`;
}

/** 把摘要聚合成周期快照；相同 runId 不重复计数。 */
export function buildSnapshot(summaries: readonly RunSummary[], generatedAt: string): EvolutionSnapshot {
  const unique = dedupeSummaries(summaries);
  const byFailureTag: Partial<Record<FailureTag, number>> = {};
  const byApp: Record<string, { runs: number; success: number; failure: number }> = {};
  const assistance = { security: 0, knowledge: 0, clarify: 0 };
  const model = { calls: 0, timeouts: 0, cost: 0 };
  const actions = { total: 0, failed: 0, guardBlocks: 0, changed: 0 };
  let success = 0;
  let failure = 0;
  let partial = 0;
  let aborted = 0;
  const exp = new Map<string, { app: string; playbookId: string | null; runs: number; success: number; modelCalls: number; actions: number; runIds: string[] }>();
  for (const s of unique) {
    if (s.outcome === "success") success++;
    else if (s.outcome === "fail") failure++;
    else if (s.outcome === "partial") partial++;
    else aborted++;
    if (s.failureTag) byFailureTag[s.failureTag] = (byFailureTag[s.failureTag] ?? 0) + 1;
    if (s.app) {
      const row = (byApp[s.app] ??= { runs: 0, success: 0, failure: 0 });
      row.runs++;
      if (s.outcome === "success") row.success++;
      if (s.outcome === "fail") row.failure++;
    }
    model.calls += s.modelCalls;
    model.timeouts += s.modelTimeouts;
    model.cost += s.cost;
    actions.total += s.actionCount;
    actions.failed += s.actionFailures;
    actions.guardBlocks += s.guardBlocks;
    actions.changed += s.changedActions;
    assistance.security += s.assistance.security;
    assistance.knowledge += s.assistance.knowledge;
    assistance.clarify += s.assistance.clarify;
    if (s.playbookId && s.app) {
      const key = experienceKey(s);
      const row = exp.get(key) ?? { app: s.app, playbookId: s.playbookId, runs: 0, success: 0, modelCalls: 0, actions: 0, runIds: [] };
      row.runs++;
      if (s.outcome === "success") row.success++;
      row.modelCalls += s.modelCalls;
      row.actions += s.actionCount;
      if (row.runIds.length < MAX_EVIDENCE_RUN_IDS && !row.runIds.includes(s.runId)) row.runIds.push(s.runId);
      exp.set(key, row);
    }
  }
  const times = unique.map((s) => s.at).sort();
  const successExperiences: SuccessExperience[] = [...exp.entries()]
    .filter(([, row]) => row.runs > 0)
    .map(([key, row]) => ({
      key,
      app: row.app,
      playbookId: row.playbookId,
      runs: row.runs,
      successRate: row.runs > 0 ? row.success / row.runs : 0,
      modelCallsAvg: row.runs > 0 ? row.modelCalls / row.runs : 0,
      actionCountAvg: row.runs > 0 ? row.actions / row.runs : 0,
      evidenceRunIds: row.runIds,
    }))
    .sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
  return {
    schema: 1,
    generatedAt,
    window: { from: times[0] ?? null, to: times[times.length - 1] ?? null },
    runs: unique.length,
    success,
    failure,
    partial,
    aborted,
    byFailureTag,
    byApp,
    model,
    actions,
    assistance,
    successExperiences,
  };
}
