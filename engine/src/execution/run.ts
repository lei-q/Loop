import type { AnyTrajectoryEvent, BlobRef, EventType, Payloads, Scope } from "../trajectory/events.ts";
import type { ExecResult } from "../governance/gateway.ts";
import { readRun, type EventDraft, type TrajectoryWriter } from "../trajectory/writer.ts";

/** 续做窗口：中断后用户任务允许从断点继续的时限（D-12）。 */
export const RESUME_WINDOW_MS = 10 * 60 * 1000;

export const UNKNOWN_OUTCOME = "手机动作结果未知，请先核对手机上的实际结果，避免重复操作";

export function actionOutcome(result: ExecResult, changed: boolean, duration: number): Payloads["ActionExecuted"] {
  return {
    ok: result.ok,
    error: result.error,
    screen_changed: changed,
    duration_ms: Math.max(0, duration),
    ...(result.ms !== undefined ? { device_ms: result.ms } : {}),
    ...(result.dispatchAtMs !== undefined ? { dispatch_at_ms: result.dispatchAtMs } : {}),
    ...(result.firstChangeMs !== undefined ? { first_change_ms: result.firstChangeMs } : {}),
    ...(result.control ? { queue_ms: result.control.queueMs, write_ms: result.control.writeMs } : {}),
    ...(result.preflightMs !== undefined ? { preflight_ms: result.preflightMs } : {}),
    ...(result.via ? { via: result.via } : {}),
    ...(result.outcomeUnknown ? { outcome_unknown: true } : {}),
    ...(result.errorCode ? { error_code: result.errorCode } : {}),
    ...(result.suggestion ? { suggestion: result.suggestion } : {}),
    ...(result.notes?.length ? { notes: result.notes } : {}),
    ...(result.gate ? { gate_id: result.gate.id } : {}),
  };
}

export class RunError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RunError";
    this.code = code;
  }
}

export type RunStatus = "running" | "awaiting_assistance" | "taken_over" | "interrupted" | "finished";
export type Trigger = Payloads["RunStarted"]["trigger"];
export type Mode = Payloads["RunStarted"]["mode"];

interface SubgoalState {
  id: string;
  status: "active" | "accepted" | "failed";
}

/** 一次已执行、带逆操作的动作，可能需要补偿。 */
export interface ExecutedReversible {
  actionEventId: string;
  subgoalId: string | null;
  /** 执行时的运行模式。 */
  mode: Mode;
  inverse: NonNullable<Payloads["ActionRequested"]["inverse"]>;
}

export interface RecoveryPlan {
  /** 需要先完成的补偿（按执行的逆序）。 */
  compensations: ExecutedReversible[];
  next:
    | { kind: "resume"; afterSubgoalId: string | null }
    | { kind: "end"; outcome: "aborted" }
    | { kind: "end_and_notify"; acceptedSubgoals: string[] }
    | { kind: "return_pending"; pendingActionId: string | null };
}

/** 运行内允许出现、但由运行聚合不关心状态的事件。 */
const PASSIVE: ReadonlySet<EventType> = new Set<EventType>([
  "ObservationTaken",
  "TempPageRegistered",
  "ModelCalled",
  "OtpFilled",
  "Escalated",
  "NavigationFallback",
  "LeakDetected",
  "HumanActionObserved",
  "GroundTruthRecorded",
  "LabelAttached",
]);

/** 人工接管、等待协助、中断期间仍然允许的事件。 */
const ALLOWED_WHILE_PAUSED: ReadonlySet<EventType> = new Set<EventType>([
  "RunInterrupted",
  "ObservationTaken",
  "ModelCalled",
  "AssistanceResolved",
  "TakeoverStarted",
  "TakeoverEnded",
  "GroundTruthRecorded",
  "LabelAttached",
  "LeakDetected",
]);

const ALLOWED_WHILE_INTERRUPTED: ReadonlySet<EventType> = new Set<EventType>([
  "ObservationTaken",
  "ModelCalled",
  "ActionRequested",
  "GuardDecided",
  "ActionExecuted",
  "CompensationExecuted",
  "CompensationCompleted",
  "RunResumed",
  "RunFinished",
  "GroundTruthRecorded",
  "LabelAttached",
]);

/**
 * 运行聚合（任务执行上下文）。状态完全由轨迹事件折叠得到，不单独存储。
 * 不变量：同一时刻只有一个子目标在进行；运行模式只能从执行模式降为学习模式；
 * 动作必须先经守卫放行才能执行；结束前必须完成到期的补偿；等待协助、人工接管期间不能执行动作。
 */
export class Run {
  readonly runId: string;
  readonly scope: Scope;
  readonly deviceId: string | null;
  readonly trigger: Trigger;
  readonly taskText: string;
  readonly targetApp?: string;
  readonly startedAt: number;
  readonly claims: {subgoalId:string;evidence:string}[] = [];
  modelCost = 0;
  private readonly commits = new Set<string>();
  private submitted = false;
  readonly pendingActionId: string | null;
  private _mode: Mode;
  private _status: RunStatus = "running";
  private _lastSeq = 0;
  private _lastEventAt = 0;
  private readonly subgoals = new Map<string, SubgoalState>();
  private activeSubgoal: string | null = null;
  private readonly acceptedOrder: string[] = [];
  private readonly requests = new Map<string, { primitive: string; inverse: ExecutedReversible["inverse"] | null; subgoalId: string | null; mode: Mode; allowed: boolean | null; executed: boolean }>();
  private readonly swipes = new Map<string, number>();

  private readonly executedReversible: ExecutedReversible[] = [];
  private readonly compensated = new Set<string>();
  private compensationCompleted = false;
  private uncertain = false;

  get outcomeUnknown(): boolean {
    return this.uncertain;
  }
  private pausedBefore: RunStatus = "running";

  private constructor(started: AnyTrajectoryEvent & { type: "RunStarted" }) {
    this.runId = started.run_id!;
    this.scope = started.scope;
    this.deviceId = started.device_id;
    this.trigger = started.payload.trigger;
    this.taskText = started.payload.task_text;
    this.targetApp = started.payload.target_app;
    this.startedAt = Date.parse(started.ts);
    this.pendingActionId = started.payload.pending_action_id;
    this._mode = started.payload.mode;
    this._lastSeq = started.seq ?? 1;
    this._lastEventAt = Date.parse(started.ts);
  }

  /** 由一次运行的全部事件（按 seq 排列）重建。 */
  static fromEvents(events: readonly AnyTrajectoryEvent[]): Run {
    const [first, ...rest] = events;
    if (!first || first.type !== "RunStarted") throw new RunError("bad_history", "运行的第一条事件必须是 RunStarted");
    const run = new Run(first);
    for (const e of rest) run.apply(e);
    // 宿主派发后、读回输入框前进程可能退出。已放行但无最终回执的编辑不能自动续写。
    if (run.status !== "finished" && [...run.requests].some(([id,r]) =>
      r.allowed && !r.executed && (run.commits.has(id) || r.primitive === "act.input" || r.primitive === "act.clear_input"))) {
      run.uncertain = true;
    }
    return run;
  }

  get mode(): Mode {
    return this._mode;
  }
  get status(): RunStatus {
    return this._status;
  }
  /** 最后一个事件的时间（不含 RunInterrupted），用于判断是否超出续做窗口、是否已经停摆。 */
  get lastEventAt(): number {
    return this._lastEventAt;
  }

  get executedSteps(): number {
    let count = 0;
    for (const request of this.requests.values()) if (request.executed) count++;
    return count;
  }

  get committedBeforeInterruption(): boolean {
    return this.submitted;
  }

  get lastSeq(): number {
    return this._lastSeq;
  }
  get activeSubgoalId(): string | null {
    return this.activeSubgoal;
  }
  get acceptedSubgoals(): string[] {
    return [...this.acceptedOrder];
  }
  /** 按原始子目标计数，包含重试和从轨迹恢复前已成功派发的手势。 */
  swipeCount(id: string): number {
    return this.swipes.get(id) ?? 0;
  }
  hasSubgoal(id: string): boolean {
    return this.subgoals.has(id);
  }

  /** 检查一条事件能否追加到当前状态之后；不能则抛出 RunError。不修改状态。 */
  check(type: EventType, payload: unknown, causationId: string | null, subgoalId: string | null): void {
    if (this._status === "finished" && type !== "GroundTruthRecorded" && type !== "LabelAttached") {
      throw new RunError("run_finished", "运行已结束");
    }
    if (type === "RunStarted") throw new RunError("already_started", "运行已经开始");
    if ((this._status === "awaiting_assistance" || this._status === "taken_over") && !ALLOWED_WHILE_PAUSED.has(type)) {
      throw new RunError("paused", `运行处于${this._status === "taken_over" ? "人工接管" : "等待协助"}状态，不能执行 ${type}`);
    }
    if (this._status === "interrupted" && !ALLOWED_WHILE_INTERRUPTED.has(type)) {
      throw new RunError("interrupted", `运行已中断，恢复前只能补偿、续做或结束，不能执行 ${type}`);
    }
    const p = payload as Record<string, unknown>;
    if (this.uncertain && (type === "ActionRequested" || type === "RunResumed" || (type === "RunFinished" && p["outcome"] === "success"))) {
      throw new RunError("outcome_unknown", UNKNOWN_OUTCOME);
    }
    switch (type) {
      case "SubgoalStarted":
        if (this.activeSubgoal !== null) throw new RunError("subgoal_active", `子目标 ${this.activeSubgoal} 尚未结束`);
        if (this.subgoals.has(String(p["subgoal_id"]))) throw new RunError("subgoal_exists", "子目标 ID 重复");
        break;
      case "SubgoalAccepted":
      case "SubgoalFailed":
        if (p["subgoal_id"] !== this.activeSubgoal) throw new RunError("not_active_subgoal", "只能验收当前进行中的子目标");
        break;
      case "ModeDowngraded":
        if (this._mode !== "execution" || p["from"] !== "execution" || p["to"] !== "learning") {
          throw new RunError("bad_mode_switch", "运行模式只能从执行模式降为学习模式");
        }
        break;
      case "ActionRequested":
        if (subgoalId !== null && subgoalId !== this.activeSubgoal) throw new RunError("not_active_subgoal", "动作必须属于当前进行中的子目标");
        break;
      case "GuardDecided": {
        const r = causationId ? this.requests.get(causationId) : undefined;
        if (!r) throw new RunError("no_request", "守卫判定必须对应一个动作请求");
        // 宿主底线可能在引擎放行之后拒绝同一个动作（契约 §2.2）：这是第二次判定，不是重复判定
        const hostFloor = Array.isArray(p["matched_rules"]) && (p["matched_rules"] as string[]).includes("host_floor");
        if (r.allowed !== null && !(hostFloor && r.allowed === true)) throw new RunError("no_request", "守卫判定必须对应一个尚未判定的动作请求");
        break;
      }
      case "ActionExecuted": {
        const r = causationId ? this.requests.get(causationId) : undefined;
        if (!r) throw new RunError("no_request", "执行事件必须对应一个动作请求");
        if (r.allowed !== true) throw new RunError("not_allowed", "动作没有经守卫放行，不能执行");
        if (r.executed) throw new RunError("already_executed", "同一个动作请求只能执行一次");
        break;
      }
      case "AssistanceRequested":
        if (this._status !== "running") throw new RunError("bad_status", "只有运行中才能发起协助请求");
        break;
      case "AssistanceResolved":
        if (this._status !== "awaiting_assistance") throw new RunError("bad_status", "没有等待中的协助请求");
        break;
      case "TakeoverEnded":
        if (this._status !== "taken_over") throw new RunError("bad_status", "当前不在人工接管中");
        break;
      case "CompensationExecuted": {
        const id = String(p["for_event_id"]);
        if (!this.executedReversible.some((x) => x.actionEventId === id)) throw new RunError("not_reversible", "只能补偿已执行且带逆操作的动作");
        if (this.compensated.has(id)) throw new RunError("already_compensated", "该动作已经补偿过");
        break;
      }
      case "CompensationCompleted": {
        const left = this.compensationsDue().length;
        if (left > 0) throw new RunError("compensation_incomplete", `还有 ${left} 个到期的补偿没有执行`);
        break;
      }
      case "RunResumed":
        if (this._status !== "interrupted") throw new RunError("bad_status", "只有中断的运行才能续做");
        if (this._mode !== "execution" || (this.trigger !== "user" && this.trigger !== "daily_plan")) {
          throw new RunError("not_resumable", "只有执行模式下的用户任务和日常计划可以续做（D-12）");
        }
        if (this.compensationsDue().length > 0) throw new RunError("compensation_incomplete", "续做前必须先完成补偿");
        break;
      case "RunFinished":
        if (!this.uncertain && (this.compensationsDue().length > 0 || (this.hadDueCompensation() && !this.compensationCompleted))) {
          throw new RunError("compensation_incomplete", "结束前必须先完成补偿");
        }
        break;
    }
  }

  /** 应用一条已写入轨迹的事件。 */
  apply(e: AnyTrajectoryEvent): void {
    if (e.run_id !== this.runId) throw new RunError("wrong_run", "事件不属于这次运行");
    if (e.seq === null || e.seq !== this._lastSeq + 1) throw new RunError("bad_seq", `事件 seq 不连续：期望 ${this._lastSeq + 1}，得到 ${e.seq}`);
    this.check(e.type, e.payload, e.causation_id, e.subgoal_id);
    this._lastSeq = e.seq;
    // 续做窗口按中断前最后一次活动计算，补写的 RunInterrupted 不算活动
    if (e.type !== "RunInterrupted") this._lastEventAt = Date.parse(e.ts);

    switch (e.type) {
      case "ModelCalled":
        this.modelCost += e.payload.cost;
        break;
      case "SubgoalStarted":
        this.subgoals.set(e.payload.subgoal_id, { id: e.payload.subgoal_id, status: "active" });
        this.activeSubgoal = e.payload.subgoal_id;
        break;
      case "SubgoalAccepted":
        if (e.payload.rule_results.planner_claimed && e.payload.claim) {
          this.claims.push({subgoalId:e.payload.subgoal_id,evidence:e.payload.claim});
        }
        this.subgoals.get(e.payload.subgoal_id)!.status = "accepted";
        this.acceptedOrder.push(e.payload.subgoal_id);
        this.activeSubgoal = null;
        break;
      case "SubgoalFailed":
        this.subgoals.get(e.payload.subgoal_id)!.status = "failed";
        this.activeSubgoal = null;
        break;
      case "ModeDowngraded":
        this._mode = "learning";
        break;
      case "ActionRequested":
        this.requests.set(e.event_id, { primitive: e.payload.primitive, inverse: e.payload.inverse, subgoalId: e.subgoal_id, mode: this._mode, allowed: null, executed: false });
        break;
      case "GuardDecided": {
        const r = this.requests.get(e.causation_id!)!;
        // 宿主底线的判定单独记一笔：它不改变「引擎放行过」这个事实，否则后面那条执行事件会被判成越权
        const hostFloor = e.payload.matched_rules.includes("host_floor");
        if (e.payload.reason === "task_commit" && e.payload.verdict === "allow") this.commits.add(e.causation_id!);
        if (!hostFloor) r.allowed = e.payload.verdict === "allow";
        break;
      }
      case "ActionExecuted": {
        const r = this.requests.get(e.causation_id!)!;
        r.executed = true;
        if (e.payload.ok && this.commits.has(e.causation_id!)) this.submitted = true;
        if (e.payload.outcome_unknown) this.uncertain = true;
        if (e.payload.ok && r.primitive === "act.swipe" && r.subgoalId) {
          const id = r.subgoalId.split("#")[0]!;
          this.swipes.set(id, this.swipeCount(id) + 1);
        }
        if (e.payload.ok && r.inverse) {
          this.executedReversible.push({ actionEventId: e.causation_id!, subgoalId: r.subgoalId, mode: r.mode, inverse: r.inverse });
        }
        break;
      }
      case "AssistanceRequested":
        this._status = "awaiting_assistance";
        break;
      case "AssistanceResolved":
        this._status = "running";
        break;
      case "TakeoverStarted":
        this.pausedBefore = this._status;
        this._status = "taken_over";
        break;
      case "TakeoverEnded":
        this._status = this.pausedBefore;
        break;
      case "CompensationExecuted":
        if (e.payload.outcome_unknown) this.uncertain = true;
        this.compensated.add(e.payload.for_event_id);
        break;
      case "CompensationCompleted":
        this.compensationCompleted = true;
        break;
      case "RunInterrupted":
        this._status = "interrupted";
        break;
      case "RunResumed":
        this._status = "running";
        // 从最后一个已验收的子目标之后重新开始
        if (this.activeSubgoal !== null) {
          this.subgoals.get(this.activeSubgoal)!.status = "failed";
          this.activeSubgoal = null;
        }
        break;
      case "RunFinished":
        this._status = "finished";
        break;
      default:
        if (!PASSIVE.has(e.type) && e.type !== "RunStarted") {
          // 其他运行内事件（如 PendingAction* 不应出现在运行里）
          throw new RunError("unexpected_event", `运行轨迹中不应出现 ${e.type}`);
        }
    }
  }

  /**
   * 到期的补偿（按执行的逆序）。规则：
   * - 空闲复验、补偿任务：全部带逆操作的已执行动作都要补偿；
   * - 用户任务、日常计划、提交任务：只补偿学习模式下、所属子目标没有被验收的动作（探索走的弯路）；
   *   已验收子目标中的动作是用户想要的结果，不补偿。
   */
  compensationsDue(): ExecutedReversible[] {
    // 位于哪个页面、哪些副作用生效都待核对，逆操作也可能误触。
    if (this.uncertain) return [];
    const all = this.trigger === "revalidation" || this.trigger === "compensation";
    return this.executedReversible
      .filter((x) => !this.compensated.has(x.actionEventId))
      .filter((x) => all || (x.mode === "learning" && !(x.subgoalId !== null && this.subgoals.get(x.subgoalId)?.status === "accepted")))
      .reverse();
  }

  private hadDueCompensation(): boolean {
    const all = this.trigger === "revalidation" || this.trigger === "compensation";
    return this.executedReversible.some(
      (x) => all || (x.mode === "learning" && !(x.subgoalId !== null && this.subgoals.get(x.subgoalId)?.status === "accepted")),
    );
  }

  /** 中断后的恢复计划（D-12）：先补偿，再按运行类型决定续做、结束或退回待确认。 */
  recoveryPlan(now: number, windowMs: number = RESUME_WINDOW_MS): RecoveryPlan | null {
    if (this._status === "finished") return null;
    // 中断时进行中的子目标视为未验收，它的副作用也属于要补偿的弯路
    const compensations = this.compensationsDue();
    if (this.uncertain || this.submitted) return { compensations, next: { kind: "end_and_notify", acceptedSubgoals: [...this.acceptedOrder] } };
    if (this.trigger === "submission") return { compensations, next: { kind: "return_pending", pendingActionId: this.pendingActionId } };
    if (this._mode === "learning" || this.trigger === "revalidation" || this.trigger === "compensation") {
      return { compensations, next: { kind: "end", outcome: "aborted" } };
    }
    if (now - this._lastEventAt <= windowMs) {
      return { compensations, next: { kind: "resume", afterSubgoalId: this.acceptedOrder.at(-1) ?? null } };
    }
    return { compensations, next: { kind: "end_and_notify", acceptedSubgoals: [...this.acceptedOrder] } };
  }
}

// ---------------------------------------------------------------------------
// 记录入口：先按聚合校验，再写轨迹，再应用
// ---------------------------------------------------------------------------

type RunDraft<K extends EventType> = Omit<EventDraft<K>, "run_id" | "scope" | "device_id">;

export class RunRecorder {
  readonly run: Run;
  private readonly writer: TrajectoryWriter;

  private constructor(run: Run, writer: TrajectoryWriter) {
    this.run = run;
    this.writer = writer;
  }

  static start(writer: TrajectoryWriter, started: EventDraft<"RunStarted">): RunRecorder {
    const e = writer.append(started);
    return new RunRecorder(Run.fromEvents([e as AnyTrajectoryEvent]), writer);
  }

  /** 从轨迹重建一次运行，用于重启后恢复。 */
  static resume(root: string, writer: TrajectoryWriter, scope: Scope, runId: string): RunRecorder {
    const { events } = readRun(root, scope, runId);
    if (events.length === 0) throw new RunError("not_found", `找不到运行 ${runId}`);
    return new RunRecorder(Run.fromEvents(events), writer);
  }

  record<K extends EventType>(draft: RunDraft<K>): AnyTrajectoryEvent {
    this.run.check(draft.type, draft.payload, draft.causation_id, draft.subgoal_id);
    const e = this.writer.append({ ...draft, run_id: this.run.runId, scope: this.run.scope, device_id: this.run.deviceId } as EventDraft<K>) as AnyTrajectoryEvent;
    this.run.apply(e);
    return e;
  }

  /** 把截图或控件树存为本次运行所属作用域内的 blob。 */
  putBlob(data: Uint8Array, kind: "png" | "xml"): BlobRef {
    return this.writer.putBlob(this.run.scope, data, kind);
  }

  /** 其他上下文直接写入本运行轨迹的事件（如 LeakDetected），读回并应用到聚合。 */
  catchUp(writer: TrajectoryWriter = this.writer): void {
    for (const e of readRun(writer.root, this.run.scope, this.run.runId).events) {
      if (e.seq !== null && e.seq > this.run.lastSeq) this.run.apply(e);
    }
  }

  /** 重启后发现运行没有正常结束：补写 RunInterrupted。 */
  markInterrupted(detectedAt: number): AnyTrajectoryEvent | null {
    if (this.run.status === "finished" || this.run.status === "interrupted") return null;
    return this.record({
      type: "RunInterrupted",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { last_seq: this.run.lastSeq, detected_at: new Date(detectedAt).toISOString() },
    });
  }
}
