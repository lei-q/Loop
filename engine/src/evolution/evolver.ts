import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inconclusive, failedAfterReplay } from "../trajectory/learning-evidence.ts";
import { matchesStep } from "../knowledge/revision.ts";
import { basename, dirname, join } from "node:path";
import { readJson, readSnapshot, withSnapshot } from "../shared/persistence.ts";
import type { AdmissionResult, KnowledgeStore } from "../knowledge/store.ts";
import { observedProfiles } from "../knowledge/page-profile.ts";
import type { Scope } from "../trajectory/events.ts";
import { listRuns, listScopes, readBlob, readRun } from "../trajectory/writer.ts";
import { attributeFailureDetailed, isFailure, type Attribution, type FailureReviewer } from "./attribution.ts";
import { replayCase } from "../feedback/proposal.ts";
import { runEnvironment, assistanceOf, edgeIdFor, environmentIssues, extractTransitions, intentOf, nodeIdFor, wrongTurns, judgeByRules, provenanceFor, selfReportedSubgoals, toChange, toPlaybook, type Judgment, type ModelReview, type SketchResolver } from "./abstraction.ts";

export interface EvolutionReport {
  runId: string;
  scope: Scope;
  judgment: Judgment;
  admitted: AdmissionResult[];
  dropped: Array<{ actionEventId: string; reason: string }>;
  /** 规则通过但没有模型复核：暂不入库，也不记为已处理。 */
  awaitingReview: boolean;
  /** 失败归因还等模型复核（规则判不了、reviewer 不可用或未配置）：暂不记为已处理。 */
  attributionPending?: boolean;
  attributionReason?: string;
  /** 失败归因（只对失败的运行）。 */
  attribution?: Attribution;
  /** 新打上的负向标注（这类任务在某个页面走错的那一下）。 */
  negatives?: Array<{ edgeId: string; intent: string; label: string; why: "detour" | "playbook_step_failed" | "attributed_gap" }>;
  /** playbook：新建或记一次结果；没生成时给出原因。 */
  playbook?: { id: string; created: boolean; success: boolean } | { reason: string } | { id: string; skipped: string };
}

interface LedgerEntry {
  at: string;
  admitted: boolean;
  rule?: Judgment["rule"];
  model?: Judgment["model"];
  disagreement?: boolean;
  selfReported?: string[];
  assistance?: Judgment["assistance"];
  /** 写入知识的来源（exploration / demonstration）。 */
  source?: string;
  attribution?: Attribution;
}

interface DeferredReview {
  attempts?: number;
  at: string;
  kind: "review" | "attribution" | "research" | "reflection";
  reason: "unconfigured" | "unavailable" | "queued";
  route?: string;
}

/** 已处理过的运行：保证同一次运行只入库一次（否则成功次数会被重复计入置信度）。 */
export class ProcessedLedger {
  private readonly file: string;
  private done: Record<string, LedgerEntry>;

  private readonly pendingFile: string;
  private pending: Record<string, DeferredReview>;

  private constructor(file: string) {
    this.file = file;
    this.pendingFile = join(dirname(file), basename(file, ".json") + "-pending.json");
    this.done = readJson(file, {});
    this.pending = readJson(this.pendingFile, {});
  }

  static open(file: string): ProcessedLedger {
    return readSnapshot(dirname(file), () => new ProcessedLedger(file));
  }

  has(runId: string): boolean {
    return Object.hasOwn(this.done, runId);
  }

  deferred(runId: string): DeferredReview | undefined {
    return Object.hasOwn(this.pending, runId) ? this.pending[runId] : undefined;
  }

  pendingFor(route: string, kind: DeferredReview["kind"] = "reflection"): string[] {
    return Object.entries(this.pending).filter(([,item]) => item.route === route && item.kind === kind)
      .sort(([,a],[,b]) => a.at.localeCompare(b.at)).map(([id]) => id);
  }

  hasQueuedWork(): boolean {
    return Object.values(this.pending).some(item => item.route !== undefined);
  }

  defer(runIds: string[], kind: DeferredReview["kind"], reason: DeferredReview["reason"], now: number, route?: string) {
    if (!runIds.length) return;
    this.pending = withSnapshot(dirname(this.file), writes => {
      const entries = new Map(Object.entries(readJson<Record<string, DeferredReview>>(this.pendingFile, {})));
      const done = readJson<Record<string, LedgerEntry>>(this.file, {});
      for (const id of runIds) {
        if (!Object.hasOwn(done, id)) entries.set(id, { kind, reason, at: new Date(now).toISOString(), ...(route ? {route} : {}) });
      }
      const pending = Object.fromEntries(entries);
      writes.set(basename(this.pendingFile), JSON.stringify(pending, null, 2));
      return pending;
    });
  }

  /** 在持有 claim 时先记下本次尝试，避免进程中断导致无限重试。 */
  beginAttempt(runId: string): number {
    const attempts = withSnapshot(dirname(this.file), writes => {
      const pending = readJson<Record<string, DeferredReview>>(this.pendingFile, {});
      const item = pending[runId];
      if (!item?.route || item.route !== this.deferred(runId)?.route) return 0;
      const prior = item.attempts ?? (item.reason === "unavailable" ? 1 : 0);
      if (prior >= 2) return -1;
      item.attempts = prior + 1;
      item.at = new Date().toISOString();
      writes.set(basename(this.pendingFile),JSON.stringify(pending,null,2));
      this.pending = pending;
      return item.attempts;
    });
    if (attempts < 0) this.add(runId,false,Date.now());
    return Math.max(0,attempts);
  }

  /** 同一账本串行取得下一项，独立于知识库和快照的短事务。进程退出时 SQLite 自动释放写锁。 */
  claim(runId: string): (() => void) | undefined {
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, "." + basename(this.file) + ".work.sqlite"));
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      db.close();
      if ((error as { errcode?: number }).errcode === 5 || (error as { code?: string }).code === "SQLITE_BUSY") return;
      throw error;
    }
    try {
      if (ProcessedLedger.open(this.file).has(runId)) {
        db.close();
        return;
      }
      return () => db.close();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get(runId: string): LedgerEntry | undefined {
    return this.has(runId) ? this.done[runId] : undefined;
  }

  /** 同时保存裁判记录：规则结论、模型结论与是否分歧（进化分册“裁判记录”）。 */
  add(runId: string, admitted: boolean, now: number, judgment?: Judgment, attribution?: Attribution, source?: "reuse"): void {
    const entry: LedgerEntry = {
      at: new Date(now).toISOString(),
      admitted,
      ...(attribution ? { attribution } : {}),
      ...(judgment ? { rule: judgment.rule, model: judgment.model, disagreement: judgment.disagreement, selfReported: judgment.selfReported, assistance: judgment.assistance, source: source ?? provenanceFor(judgment).source } : {}),
    };
    const merged = withSnapshot(dirname(this.file), writes => {
      const done = readJson<Record<string, LedgerEntry>>(this.file, {});
      const entries = Object.hasOwn(done, runId) ? done : { ...done, [runId]: entry };
      writes.set(basename(this.file), JSON.stringify(entries, null, 2));
      const pending = readJson<Record<string, DeferredReview>>(this.pendingFile, {});
      if (Object.hasOwn(pending, runId)) {
        delete pending[runId];
        writes.set(basename(this.pendingFile), JSON.stringify(pending, null, 2));
      }
      return entries;
    });
    this.done = merged;
    delete this.pending[runId];
  }
}

/**
 * 抽象入库（进化上下文，ADR 0002、0005）：读取全部作用域中已结束、未处理的运行，
 * 先裁判，再把通过的运行抽成页面图增量，经知识库唯一的入库入口写入。
 * 进化是唯一获准跨账号读取轨迹的一方；写入知识的只有参数化后的页面、动作与结果。
 */
export async function abstractAll(opts: {
  trajectoryRoot: string;
  /** 桌面只处理刚结束的运行，不能用本次授权复核历史或影子轨迹。 */
  only?: { scope: Scope; runId: string };
  maxRuns?: number;
  store: KnowledgeStore;
  ledger: ProcessedLedger;
  review?: ModelReview;
  /** 失败归因的模型复核；不提供时只做规则初判。 */
  failureReviewer?: FailureReviewer;
  /** 旧轨迹没有记录骨架摘要时，从控件树原件重新计算。 */
  sketchFor?: (scope: Scope) => SketchResolver;
  now: number;
}): Promise<EvolutionReport[]> {
  const reports: EvolutionReport[] = [];
  const candidates = opts.only ? [opts.only] : listScopes(opts.trajectoryRoot).flatMap(scope =>
    listRuns(opts.trajectoryRoot, scope).filter(id => !opts.ledger.has(id)).map(runId => ({ scope, runId })));
  // 限量时，缺模型或反复超时的一项不能长期阻塞后续运行。
  if (opts.maxRuns !== undefined) {
    candidates.sort((a, b) => (opts.ledger.deferred(a.runId)?.at ?? "").localeCompare(opts.ledger.deferred(b.runId)?.at ?? ""));
  }
  for (const { scope, runId } of candidates) {
    if (opts.maxRuns !== undefined && reports.length >= opts.maxRuns) break;
    if (opts.ledger.has(runId)) continue;
    const { events, corruptLines } = readRun(opts.trajectoryRoot, scope, runId);
    const started = events.find((e) => e.type === "RunStarted");
    const finished = events.find((e) => e.type === "RunFinished");
    if (!started || !finished || corruptLines || started.payload.origin === "shadow" ||
        started.payload.trigger === "revalidation" || finished.payload.outcome === "aborted") continue;
    const release = opts.ledger.claim(runId);
    if (!release) continue;
    try {
      const rule = judgeByRules(events);
      const usedPlaybook = started.payload.playbook_id;
      if (rule.pass && usedPlaybook && opts.store.playbook(usedPlaybook)?.outcomes.some(o => o.success && o.runId === runId)) {
        // 已核对的复用只保留一次成败。后台不再为同一条证据调用裁判，也不提炼新的页面或流程。
        const judgment: Judgment = { runId, rule, model: null, selfReported: selfReportedSubgoals(events),
          assistance: assistanceOf(events), admit: false, disagreement: false };
        opts.ledger.add(runId, false, opts.now, judgment, undefined, "reuse");
        reports.push({ runId, scope, judgment, admitted: [], dropped: [], awaitingReview: false,
          playbook: {id:usedPlaybook,created:false,success:true} });
        continue;
      }
      let reviewed = null;
      if (opts.review && rule.pass) {
        try {
          reviewed = await opts.review.review(runId, events, (ref) => readBlob(opts.trajectoryRoot, scope, ref));
        } catch {
          reviewed = { pass: false, unavailable: true, reason: "模型复核调用失败" };
        }
      }
      // 复核没做成（调用失败、超时）不是“不通过”：和没有复核一样，留待下次
      const unavailable = reviewed?.unavailable === true;
      const model = reviewed && !unavailable ? { pass: reviewed.pass, reason: reviewed.reason } : null;
      // 双重裁判：规则与模型都通过才入库；没有模型复核时不入库
      const judgment: Judgment = {
        runId,
        rule,
        model,
        selfReported: selfReportedSubgoals(events),
        assistance: assistanceOf(events),
        fromDemonstration: events.some((e) => e.type === "RunStarted" && !!e.payload.demonstration_run_id),
        admit: rule.pass && model !== null && model.pass,
        disagreement: model !== null && model.pass !== rule.pass,
      };
      if (rule.pass && !model) {
        if (unavailable) judgment.rule = { pass: true, reasons: [`模型复核没做成：${reviewed!.reason}`] };
        opts.ledger.defer([runId], "review", opts.review ? "unavailable" : "unconfigured", opts.now);
        reports.push({ runId, scope, judgment, admitted: [], dropped: [], awaitingReview: true });
        continue;
      }

      const admitted: AdmissionResult[] = [];
      let dropped: EvolutionReport["dropped"] = [];
      let playbook: EvolutionReport["playbook"];
      let negatives: EvolutionReport["negatives"];
      const versionFor = (app: string) => app === started.payload.target_app ? started.payload.app_environment?.version : undefined;
      opts.store.transaction(store => {
        // 执行模式的运行结束时已经把结果回写过一次（reuse-feedback）：同一次运行不在这里再记一遍
        const reuseRecorded = usedPlaybook ? store.playbook(usedPlaybook)?.outcomes.find(o => o.runId === runId) : undefined;
        const env = environmentIssues(events);
        const last = events.filter(e => e.type === "ActionRequested" && e.payload.replay).at(-1);
        const laterFailure = finished.payload.outcome === "fail" && last && failedAfterReplay(events, last.event_id) &&
          !events.some(e=>e.type === "Escalated" && e.payload.replay);
        const skipFailure = inconclusive(events) || laterFailure;
        if (usedPlaybook && reuseRecorded?.success && judgment.admit) {
          playbook = { id: usedPlaybook, created: false, success: true };
          return;
        }
        if (judgment.admit) {
          // 包贡献的入口由独立验证记录管理。禁止复制成无来源的本地经验，便于撤回。
          const ex = extractTransitions(events, opts.sketchFor?.(scope));
          dropped = ex.dropped;
          const apps = new Set(ex.transitions.map((t) => t.app));
          if (started.payload.target_app && started.payload.app_environment) apps.add(started.payload.target_app);
          for (const app of apps) {
            const change = toChange(app, store.graph(app), ex.transitions, store.similarity, intentOf(events) ?? undefined);
            for (const o of change.outcomes ?? []) {
              o.runId = runId;
              o.version = versionFor(app);
            }
            if (!env.length) change.profiles = observedProfiles(events, app);
            const empty = !change.profiles?.length && !change.nodes?.length && !change.edges?.length && !change.outcomes?.length && !change.fingerprints?.length && !change.nodeUpdates?.length;
            if (!empty) admitted.push(store.admit(change, provenanceFor(judgment), opts.now));
          }
          // 负向标注：弯路的第一步（见 markDetours）
          for (const n of markDetours(store, events, apps, provenanceFor(judgment), runId, opts.now, opts.sketchFor?.(scope))) (negatives ??= []).push(n);
          // playbook：只为单个 app 的任务生成；入库后的页面图用来把指纹换成节点
          const inApp = [...apps].filter((a) => ex.transitions.some((t) => t.app === a && t.fromFingerprint !== null));
          if (inApp.length === 1) {
            const app = inApp[0]!;
            const pb = toPlaybook(app, events, extractTransitions(events, opts.sketchFor?.(scope), { allAttempts: true }), resolveOrCreateNode(store, provenanceFor(judgment), opts.now));
            if ("reason" in pb) playbook = pb;
            else {
              // 同一模板下动作序列完全相同的，视为同一个 playbook：页面图里同一页面常有几个相似节点，
              // 节点 ID 不同不代表做法不同（真机：完全照做的运行被当成了新 playbook）
              const sameActions = (x: { steps: { action: unknown }[] }) => JSON.stringify(x.steps.map((s) => s.action)) === JSON.stringify(pb.steps.map((s) => s.action));
              // 按 ID 找到的也要核对动作：ID 相同、动作却不同时不能混为一谈
              const byId = store.playbook(pb.id);
              const existing = (byId && sameActions(byId) ? byId : undefined) ?? store.findPlaybooks(pb.template, opts.now).map((x) => x.playbook).find((x) => x.app === app && x.id !== pb.id && sameActions(x));
              if (!existing && byId) {
                playbook = { reason: `playbook ID ${pb.id} 已被动作不同的 playbook 占用，不入库` };
              } else if (!existing && env.length > 0) {
                // 有环境问题的运行，路线被环境扭曲过（如输入法不对时改打拼音），不学成新的做法
                playbook = { reason: `运行中有环境问题，不新建 playbook：${env.join("、")}` };
              } else {
                const id = existing?.id ?? pb.id;
                // 同一次运行只在执行模式回写时记一次；这里按需要补记新建的流程
                if (!(reuseRecorded && id === usedPlaybook)) {
                  store.admit({ app, ...(existing ? {} : { playbooks: [pb] }), playbookOutcomes: [{ playbookId: id, success: true, runId, appVersion: versionFor(app), environment: runEnvironment(events, app, runId, opts.now) }] }, provenanceFor(judgment), opts.now);
                }
                playbook = { id, created: !existing, success: true };
              }
            }
            // 照着某个 playbook 做，实际走出的步骤却不同（中途走偏，由模型补完）：原来那条没能独自完成任务，记一次失败；
            // 走偏是环境问题造成的（如输入法被切走），换哪套做法都一样，不算在 playbook 头上
            if (usedPlaybook && usedPlaybook !== (playbook && "id" in playbook ? playbook.id : null) && store.playbook(usedPlaybook) && !skipFailure && !reuseRecorded) {
              store.admit({ app: store.playbook(usedPlaybook)!.app, playbookOutcomes: [{ playbookId: usedPlaybook, success: false, runId }] }, { source: "exploration", runId, judged: "none" }, opts.now);
            }
          } else playbook = { reason: inApp.length === 0 ? "app 内没有步骤" : "跨多个 app，暂不支持" };
        }
        // 照着 playbook 做时某一步执行失败（不是环境问题）：在那一步对应的边上标注它对这类任务走不通
        if (usedPlaybook && !skipFailure && store.playbook(usedPlaybook)) {
          for (const n of failedPlaybookSteps(events, store.playbook(usedPlaybook)!, (a, fp, sk, act) => store.lookup(a, fp, sk, act)?.nodeId ?? null)) {
            const g = store.graph(n.app);
            const edge = g?.outgoing(n.from).find((e) => JSON.stringify(e.action) === JSON.stringify(n.action));
            const intent = intentOf(events);
            if (!edge || !intent) continue;
            store.admit({ app: n.app, negatives: [{ edgeId: edge.id, intent, source: "run:" + runId }],
              outcomes: [{ edgeId: edge.id, success: false, version: versionFor(n.app), runId }] }, { source: "exploration", runId, judged: "none" }, opts.now);
            (negatives ??= []).push({ edgeId: edge.id, intent, label: n.action.target?.text ?? n.action.target?.content_desc ?? n.action.primitive, why: "playbook_step_failed" });
          }
        }
        if (!judgment.admit && usedPlaybook && !rule.pass && store.playbook(usedPlaybook)) {
          if (skipFailure && !env.length) {
            playbook = { id: usedPlaybook, skipped: "缺少可归因的流程失败证据" };
          } else if (env.length > 0) {
            // 环境问题导致的失败：不算在 playbook 头上
            playbook = { id: usedPlaybook, skipped: `环境问题，不计入：${env.join("、")}` };
          } else if (reuseRecorded) {
            // 执行模式结束时已经回写过这次失败
            playbook = { id: usedPlaybook, created: false, success: false };
          } else {
            // 照着 playbook 做却失败了：记一次失败（失败结果不需要裁判）
            store.admit({ app: store.playbook(usedPlaybook)!.app, playbookOutcomes: [{ playbookId: usedPlaybook, success: false, runId }] }, { source: "exploration", runId, judged: "none" }, opts.now);
            playbook = { id: usedPlaybook, created: false, success: false };
          }
        }
      });
      // 失败归因：先规则后模型；根因是知识缺口且落在页面图已有的边上时，打负向标注。
      // 规则判不了、复核又不可用时，这次不记为已处理，下次还能再归因（不伪造结论）。
      let attribution: Attribution | undefined;
      let attributionPending: { reason: string } | null = null;
      if (isFailure(events)) {
        const detailed = await attributeFailureDetailed(runId, events, opts.failureReviewer)
          .catch(() => ({ status: "pending" as const, reason: "失败复核调用失败" }));
        if (detailed.status === "resolved") {
          attribution = detailed.attribution;
          if (!inconclusive(events)) {
            for (const n of markFromAttribution(opts.store, events, attribution, runId, opts.now)) (negatives ??= []).push(n);
          }
        } else {
          attributionPending = { reason: detailed.reason };
        }
      }
      if (attributionPending) {
        opts.ledger.defer([runId], "attribution", opts.failureReviewer ? "unavailable" : "unconfigured", opts.now);
        reports.push({
          runId, scope, judgment, admitted, dropped, awaitingReview: false,
          attributionPending: true, attributionReason: attributionPending.reason,
          ...(playbook ? { playbook } : {}),
          ...(negatives ? { negatives } : {}),
        });
        continue;
      }
      opts.ledger.add(runId, judgment.admit, opts.now, judgment, attribution);
      reports.push({ runId, scope, judgment, admitted, dropped, awaitingReview: false, ...(playbook ? { playbook } : {}), ...(negatives ? { negatives } : {}), ...(attribution ? { attribution } : {}) });
    } finally {
      release();
    }
  }
  return reports;
}

/**
 * 指纹换节点；页面图里还没有这个页面时，按本次运行（已过裁判）补一个节点。
 *
 * 真机：一次运行第一次尝试负责导航、第二次尝试接着滑完，流程按「所有尝试」抽取才连贯；
 * 但页面图只收通过验收的尝试（避免把弯路页面当成知识），第一次尝试经过的页面不在图里，
 * 流程生成就会报「有页面匹配不到页面图节点」。补节点不补边：页面是真的，路线不带。
 */
export function resolveOrCreateNode(
  store: KnowledgeStore,
  provenance: import("../knowledge/store.ts").Provenance,
  now: number,
): (app: string, fingerprint: string, sketch: number[] | undefined, activity: string) => string {
  return (app, fingerprint, sketch, activity) => {
    const hit = store.lookup(app, fingerprint, sketch, activity)?.nodeId ?? null;
    if (hit) return hit;
    const id = nodeIdFor(app, fingerprint);
    const judged = provenance.judged === "dual_judge" || provenance.judged === "maintainer";
    if (judged && !store.graph(app)?.node(id)) {
      store.admit(
        {
          app,
          nodes: [{ id, name: activity || "未知页面", kind: null, fingerprints: [fingerprint], deepLink: null, isHome: false, activity, ...(sketch ? { sketches: { [fingerprint]: sketch } } : {}), lastVerifiedVersion: null }],
        },
        provenance,
        now,
      );
    }
    return id;
  };
}

/** 照着 playbook 做时执行失败的那些步骤：动作与 playbook 某一步相同、动作前所在页面正是该步的起点。 */
function failedPlaybookSteps(
  events: readonly import("../trajectory/events.ts").AnyTrajectoryEvent[],
  pb: import("../knowledge/playbook.ts").Playbook,
  resolve: (app: string, fp: string, sketch: number[] | undefined, activity: string) => string | null,
): Array<{ app: string; from: string; action: import("../knowledge/page-graph.ts").EdgeAction }> {
  const out: Array<{ app: string; from: string; action: import("../knowledge/page-graph.ts").EdgeAction }> = [];
  let lastObs: (typeof events)[number] | null = null;
  const reqs = new Map<string, { before: (typeof events)[number] | null; action: import("../trajectory/events.ts").Payloads["ActionRequested"] }>();
  for (const e of events) {
    if (e.type === "ObservationTaken") lastObs = e;
    if (e.type === "ActionRequested") reqs.set(e.event_id, { before: lastObs, action: e.payload });
    if (e.type === "ActionExecuted" && !e.payload.ok && e.causation_id) {
      const r = reqs.get(e.causation_id);
      const b = r?.before;
      if (!r || !b || b.type !== "ObservationTaken" || !b.payload.fingerprint) continue;
      const from = resolve(b.payload.package, b.payload.fingerprint, b.payload.skeleton_sketch, b.payload.activity);
      const step = pb.steps.find((s) => s.from === from && matchesStep(s.action, r.action));
      if (step && from) out.push({ app: b.payload.package, from, action: step.action });
    }
  }
  return out;
}

/**
 * 负向标注（弯路）：在复核通过的运行里，找出走出去又绕回来的那一圈的第一步。
 * 页面图原本不收走错的路径，这里把这条真实发生过的转移补进来（不记成功），再标注它对这类任务是弯路（D-13：只降优先级、不禁止）。
 */
export function markDetours(
  store: KnowledgeStore,
  events: readonly import("../trajectory/events.ts").AnyTrajectoryEvent[],
  apps: Iterable<string>,
  provenance: import("../knowledge/store.ts").Provenance,
  runId: string,
  now: number,
  sketchFor?: SketchResolver,
): NonNullable<EvolutionReport["negatives"]> {
  const out: NonNullable<EvolutionReport["negatives"]> = [];
  const intent = intentOf(events);
  if (!intent) return out;
  const all = extractTransitions(events, sketchFor, { allAttempts: true });
  const resolve = (a: string, fp: string, sk: number[] | undefined, act: string) => store.lookup(a, fp, sk, act)?.nodeId ?? null;
  for (const app of apps) {
    for (const t of wrongTurns(app, all, resolve)) {
      const change = toChange(app, store.graph(app), [t], store.similarity);
      if (change.nodes?.length || change.edges?.length || change.fingerprints?.length) {
        store.admit({ app, ...(change.nodes?.length ? { nodes: change.nodes } : {}), ...(change.fingerprints?.length ? { fingerprints: change.fingerprints } : {}), ...(change.edges?.length ? { edges: change.edges } : {}) }, provenance, now);
      }
      const from = t.fromFingerprint ? resolve(app, t.fromFingerprint, t.fromSketch, t.fromActivity) : null;
      const to = resolve(app, t.toFingerprint, t.toSketch, t.toActivity);
      if (!from || !to || from === to) continue;
      const edgeId = edgeIdFor(app, from, to, t.action);
      if (!store.graph(app)?.edge(edgeId)) continue;
      store.admit({ app, negatives: [{ edgeId, intent, source: "run:" + runId }] }, { source: "exploration", runId, judged: "none" }, now);
      out.push({ edgeId, intent, label: t.action.target?.text ?? t.action.target?.content_desc ?? t.action.primitive, why: "detour" });
    }
  }
  return out;
}

/**
 * 由失败归因生成负向标注：根因是知识缺口（找不到入口、不会应对页面分支），根因步是一次点击、
 * 并且这次点击在页面图里有对应的边时，标注这条边对这类任务走不通。只由知识缺口类失败产生（知识术语表）。
 */
export function markFromAttribution(
  store: KnowledgeStore,
  events: readonly import("../trajectory/events.ts").AnyTrajectoryEvent[],
  a: Attribution,
  runId: string,
  now: number,
): NonNullable<EvolutionReport["negatives"]> {
  if ((a.primary !== "app_gap" && a.primary !== "page_gap") || a.rootSeq === null) return [];
  const intent = intentOf(events);
  const i = events.findIndex((e) => e.seq === a.rootSeq);
  const req = events[i];
  if (!intent || !req || req.type !== "ActionRequested" || !req.payload.target) return [];
  const before = [...events.slice(0, i)].reverse().find((e) => e.type === "ObservationTaken");
  if (!before || before.type !== "ObservationTaken" || !before.payload.fingerprint) return [];
  const from = store.lookup(before.payload.package, before.payload.fingerprint, before.payload.skeleton_sketch, before.payload.activity)?.nodeId;
  const t = req.payload.target;
  const candidates = from ? store.graph(before.payload.package)?.outgoing(from).filter(e => matchesStep(e.action,req.payload)) : [];
  const edge = candidates?.length === 1 ? candidates[0] : undefined;
  if (!edge) return [];
  store.admit({ app: before.payload.package, negatives: [{ edgeId: edge.id, intent, source: "run:" + runId }] }, { source: "exploration", runId, judged: "none" }, now);
  return [{ edgeId: edge.id, intent, label: t.text ?? t.content_desc ?? req.payload.primitive, why: "attributed_gap" }];
}

/**
 * 内置反馈包的离线回放（12-15 计划 Task 10）：每条 fixture 用调用方给的只读裁判重跑，
 * 结果必须与 fixture 里写的期望一致，全部一致才算通过；空 fixture 不算通过。
 */
export function replayBuiltinFixtures(
  fixtures: ReadonlyArray<{ events: readonly import("../trajectory/events.ts").AnyTrajectoryEvent[]; expected: { outcome: "success" | "fail" } }>,
  judge: (events: readonly import("../trajectory/events.ts").AnyTrajectoryEvent[]) => { pass: boolean },
): { ok: boolean; failed: number; total: number } {
  let failed = 0;
  for (const f of fixtures) {
    const r = replayCase({ runId: "fixture", events: [...f.events], expected: f.expected }, judge);
    if (!r.ok) failed++;
  }
  return { ok: fixtures.length > 0 && failed === 0, failed, total: fixtures.length };
}
