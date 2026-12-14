import { createHash } from "node:crypto";
import type { EventType, Payloads, Scope, Sensitive } from "../trajectory/events.ts";
import { listScopes, readScopeStream, type EventDraft, type TrajectoryWriter } from "../trajectory/writer.ts";
import { GovernanceError, type Approval } from "./aggregates.ts";
import type { ConfirmedPending, GuardDecision, GuardInput } from "./guard.ts";
import { CATEGORY_TIER, type Category } from "./risk.ts";

/** 默认有效期 24 小时（D-11）。 */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type PendingStatus = "pending" | "confirmed" | "submitted" | "rejected" | "expired";

/** 待确认动作保存的是“意图”，不是屏幕状态。 */
export interface Intent {
  /** 要发出的内容，例如私信原文、笔记正文、推送的消息。 */
  content: string;
  /** 发给谁，例如私信对象、飞书群。 */
  target: string;
  /** 发在哪里，例如 app 与页面、主机原语名。 */
  location: string;
}

export interface HostReplay {
  primitive: string;
  args: Record<string, unknown>;
}

/** 确认之后下一步做什么。 */
export type NextStep =
  | { kind: "replay_host"; pendingActionId: string; primitive: string; args: Record<string, unknown> }
  | { kind: "submission_task"; pendingActionId: string };

export type RecordedEvent = EmittedEvent;

type EmittedEvent =
  | { type: "PendingActionCreated"; payload: Payloads["PendingActionCreated"] }
  | { type: "PendingActionConfirmed"; payload: Payloads["PendingActionConfirmed"] }
  | { type: "PendingActionRejected"; payload: Payloads["PendingActionRejected"] }
  | { type: "PendingActionExpired"; payload: Payloads["PendingActionExpired"] }
  | { type: "PendingActionSubmitted"; payload: Payloads["PendingActionSubmitted"] }
  | { type: "PendingActionReturned"; payload: Payloads["PendingActionReturned"] };

export interface CreatePendingAction {
  id: string;
  decision: GuardDecision;
  input: GuardInput;
  scope: Scope;
  runId: string;
  /** 被转草稿的那条 ActionRequested 事件。 */
  causationEventId: string;
  intent: Intent;
  /** 主机原语必须提供：确认后按原样重放的参数。设备动作为 null。 */
  hostReplay: HostReplay | null;
  now: number;
  ttlMs?: number;
}

/**
 * 待确认动作（安全治理中的聚合）。
 * 状态：pending →（用户确认）confirmed → submitted；pending → rejected / expired；
 * confirmed →（内容不一致、中断、提交失败）退回 pending，需要重新确认。
 */
export class PendingAction {
  readonly id: string;
  readonly scope: Scope;
  readonly runId: string;
  readonly causationEventId: string;
  readonly kind: "host" | "device";
  readonly primitive: string;
  readonly category: Category;
  readonly targetKey: string | null;
  readonly intent: Readonly<Intent>;
  readonly hostReplay: Readonly<HostReplay> | null;
  /** 意图内容的哈希；用户确认时必须提交同一个哈希，证明确认的就是这份内容。 */
  readonly intentHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  private _status: PendingStatus = "pending";
  private _returnReason: Payloads["PendingActionReturned"]["reason"] | null = null;
  private readonly events: EmittedEvent[] = [];

  private constructor(c: CreatePendingAction, kind: "host" | "device", category: Category) {
    this.id = c.id;
    this.scope = c.scope;
    this.runId = c.runId;
    this.causationEventId = c.causationEventId;
    this.kind = kind;
    this.primitive = c.input.primitive;
    this.category = category;
    this.targetKey = c.input.targetKey;
    this.intent = Object.freeze({ ...c.intent });
    this.hostReplay = c.hostReplay ? Object.freeze({ primitive: c.hostReplay.primitive, args: { ...c.hostReplay.args } }) : null;
    this.intentHash = hashIntent(this.intent, this.hostReplay);
    this.createdAt = c.now;
    this.expiresAt = c.now + (c.ttlMs ?? DEFAULT_TTL_MS);
  }

  /** 只能由守卫判定为“转草稿”的动作创建。 */
  static create(c: CreatePendingAction): PendingAction {
    if (c.decision.verdict !== "draft" || c.decision.category === null) {
      throw new GovernanceError("not_a_draft", "只有被守卫判定为转草稿的动作才能生成待确认动作");
    }
    const kind = c.input.primitive.startsWith("host.") ? "host" : "device";
    if (kind === "host") {
      if (!c.hostReplay) throw new GovernanceError("missing_replay", "主机原语的待确认动作必须保存重放参数");
      if (c.hostReplay.primitive !== c.input.primitive) {
        throw new GovernanceError("replay_mismatch", "重放参数中的原语与被拦下的原语不一致");
      }
    } else if (c.hostReplay) {
      throw new GovernanceError("unexpected_replay", "设备动作不能按原样重放，必须走提交任务");
    }
    if ((c.ttlMs ?? DEFAULT_TTL_MS) <= 0) throw new GovernanceError("bad_ttl", "有效期必须为正数");
    const pa = new PendingAction(c, kind, c.decision.category);
    pa.events.push({
      type: "PendingActionCreated",
      payload: {
        pending_action_id: pa.id,
        intent: { ...pa.intent } as Sensitive<Intent>,
        expires_at: new Date(pa.expiresAt).toISOString(),
        created_at: new Date(pa.createdAt).toISOString(),
        run_id: pa.runId,
        kind: pa.kind,
        primitive: pa.primitive,
        category: pa.category,
        target_key: pa.targetKey,
        host_replay: pa.hostReplay ? ({ primitive: pa.hostReplay.primitive, args: { ...pa.hostReplay.args } } as Sensitive<HostReplay>) : null,
      },
    });
    return pa;
  }

  /**
   * 从轨迹事件重建（重启后恢复）。events 须为同一个待确认动作的事件，按写入顺序排列，第一条是 PendingActionCreated。
   * 重建只回放已经发生过的状态转换，不重新校验审批，也不产生新事件。
   */
  static rehydrate(scope: Scope, causationEventId: string | null, events: readonly RecordedEvent[]): PendingAction {
    const first = events[0];
    if (!first || first.type !== "PendingActionCreated") {
      throw new GovernanceError("bad_history", "待确认动作的第一条事件必须是 PendingActionCreated");
    }
    const p = first.payload;
    if (!p.run_id || !p.kind || !p.primitive || !p.category || p.target_key === undefined || !p.created_at || p.host_replay === undefined) {
      throw new GovernanceError("bad_history", `待确认动作 ${p.pending_action_id} 的创建事件缺少重建所需字段`);
    }
    if (!(p.category in CATEGORY_TIER)) throw new GovernanceError("bad_history", `未知的动作类别：${p.category}`);
    const createdAt = Date.parse(p.created_at);
    const pa = new PendingAction(
      {
        id: p.pending_action_id,
        decision: { verdict: "draft", category: p.category as Category } as GuardDecision,
        input: { primitive: p.primitive, targetKey: p.target_key } as GuardInput,
        scope,
        runId: p.run_id,
        causationEventId: causationEventId ?? "",
        intent: { ...p.intent },
        hostReplay: p.host_replay ? { primitive: p.host_replay.primitive, args: { ...p.host_replay.args } } : null,
        now: createdAt,
        ttlMs: Date.parse(p.expires_at) - createdAt,
      },
      p.kind,
      p.category as Category,
    );
    for (const e of events.slice(1)) {
      if (e.payload.pending_action_id !== pa.id) {
        throw new GovernanceError("bad_history", "重建时混入了其他待确认动作的事件");
      }
      switch (e.type) {
        case "PendingActionConfirmed":
          pa._status = "confirmed";
          break;
        case "PendingActionRejected":
          pa._status = "rejected";
          break;
        case "PendingActionExpired":
          pa._status = "expired";
          break;
        case "PendingActionSubmitted":
          pa._status = "submitted";
          break;
        case "PendingActionReturned":
          pa._status = "pending";
          pa._returnReason = e.payload.reason;
          break;
        case "PendingActionCreated":
          throw new GovernanceError("bad_history", `待确认动作 ${pa.id} 被重复创建`);
      }
    }
    return pa;
  }

  get status(): PendingStatus {
    return this._status;
  }

  /** 最近一次退回待确认的原因；没有退回过则为 null。 */
  get returnReason(): Payloads["PendingActionReturned"]["reason"] | null {
    return this._returnReason;
  }

  /** 到期则转为过期；返回是否发生了转换。 */
  expireIfDue(now: number): boolean {
    if (this._status !== "pending" || now < this.expiresAt) return false;
    this._status = "expired";
    this.events.push({ type: "PendingActionExpired", payload: { pending_action_id: this.id } });
    return true;
  }

  /** 用户确认。必须带上展示给用户的那份内容的哈希。 */
  confirm(approval: Approval, shownIntentHash: string, now: number): NextStep {
    if (approval.by !== "user") throw new GovernanceError("approval_required", "待确认动作只能由用户确认");
    this.expireIfDue(now);
    this.requireStatus("pending");
    if (shownIntentHash !== this.intentHash) {
      throw new GovernanceError("intent_changed", "确认的内容与待确认动作保存的内容不一致");
    }
    this._status = "confirmed";
    this.events.push({ type: "PendingActionConfirmed", payload: { pending_action_id: this.id } });
    if (this.kind === "host") {
      return { kind: "replay_host", pendingActionId: this.id, primitive: this.hostReplay!.primitive, args: { ...this.hostReplay!.args } };
    }
    return { kind: "submission_task", pendingActionId: this.id };
  }

  reject(approval: Approval, now: number): void {
    if (approval.by !== "user") throw new GovernanceError("approval_required", "待确认动作只能由用户拒绝");
    this.expireIfDue(now);
    this.requireStatus("pending");
    this._status = "rejected";
    this.events.push({ type: "PendingActionRejected", payload: { pending_action_id: this.id } });
  }

  /**
   * 提交任务回到草稿位置后，核对屏幕上的内容是否与确认的内容一致。
   * 一致返回 true；不一致则退回待确认，返回 false。
   */
  verifyBeforeSubmit(observedContent: string): boolean {
    this.requireStatus("confirmed");
    if (this.kind !== "device") throw new GovernanceError("not_device", "只有设备动作需要在提交前核对内容");
    if (normalize(observedContent) === normalize(this.intent.content)) return true;
    this.returnToPending("content_mismatch");
    return false;
  }

  markSubmitted(): void {
    this.requireStatus("confirmed");
    this._status = "submitted";
    this.events.push({
      type: "PendingActionSubmitted",
      payload: { pending_action_id: this.id, via: this.kind === "host" ? "host_replay" : "submission_task" },
    });
  }

  /** 提交任务中断或提交失败：退回待确认，需要用户重新确认（D-12）。 */
  returnToPending(reason: Payloads["PendingActionReturned"]["reason"]): void {
    this.requireStatus("confirmed");
    this._status = "pending";
    this._returnReason = reason;
    this.events.push({ type: "PendingActionReturned", payload: { pending_action_id: this.id, reason } });
  }

  /** 供守卫使用：只有已确认状态才能放行对应的那一次动作。 */
  toConfirmedContext(): ConfirmedPending {
    this.requireStatus("confirmed");
    return { pendingActionId: this.id, primitive: this.primitive, targetKey: this.targetKey };
  }

  /** 取出尚未写入轨迹的领域事件。 */
  drainEvents(): EmittedEvent[] {
    return this.events.splice(0, this.events.length);
  }

  private requireStatus(expected: PendingStatus): void {
    if (this._status !== expected) {
      throw new GovernanceError("bad_status", `待确认动作 ${this.id} 当前为 ${this._status}，不能执行这一操作`);
    }
  }
}

export function hashIntent(intent: Readonly<Intent>, replay: Readonly<HostReplay> | null): string {
  return createHash("sha256").update(canonical({ intent, replay })).digest("hex");
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// 仓储
// ---------------------------------------------------------------------------

export interface PendingActionRepository {
  save(pa: PendingAction): void;
  get(id: string): PendingAction | undefined;
  /** 仍在等待确认、尚未过期的待确认动作。 */
  listPending(now: number): PendingAction[];
  /** 把所有到期的待确认动作转为过期，返回发生转换的那些。 */
  expireDue(now: number): PendingAction[];
}

/** 内存实现；持久化实现待定。 */
export class InMemoryPendingActions implements PendingActionRepository {
  private readonly items = new Map<string, PendingAction>();

  save(pa: PendingAction): void {
    this.items.set(pa.id, pa);
  }

  get(id: string): PendingAction | undefined {
    return this.items.get(id);
  }

  listPending(now: number): PendingAction[] {
    return [...this.items.values()].filter((p) => p.status === "pending" && now < p.expiresAt);
  }

  expireDue(now: number): PendingAction[] {
    return [...this.items.values()].filter((p) => p.expireIfDue(now));
  }
}

// ---------------------------------------------------------------------------
// 基于轨迹的仓储：事件写入各作用域的事件流，重启后从事件重建
// ---------------------------------------------------------------------------

const PENDING_TYPES = new Set<string>([
  "PendingActionCreated",
  "PendingActionConfirmed",
  "PendingActionRejected",
  "PendingActionExpired",
  "PendingActionSubmitted",
  "PendingActionReturned",
]);

export interface LoadProblem {
  pendingActionId: string;
  scope: Scope;
  message: string;
}

/**
 * 待确认动作的持久化仓储。
 * 状态不单独存储：每次 save 把聚合新产生的事件追加到它所属作用域的事件流（run_id 为空），
 * 启动时读取全部作用域的事件流重建。意图内容只写入所属作用域，不进入其他作用域。
 */
export class TrajectoryPendingActions implements PendingActionRepository {
  private readonly writer: TrajectoryWriter;
  private readonly cache = new Map<string, PendingAction>();
  /** 加载时无法重建的待确认动作（例如历史缺字段）；不会中断加载。 */
  readonly loadProblems: LoadProblem[] = [];

  private constructor(writer: TrajectoryWriter) {
    this.writer = writer;
  }

  static load(root: string, writer: TrajectoryWriter): TrajectoryPendingActions {
    const repo = new TrajectoryPendingActions(writer);
    for (const scope of listScopes(root)) {
      const groups = new Map<string, { causation: string | null; events: RecordedEvent[] }>();
      for (const e of readScopeStream(root, scope).events) {
        if (!PENDING_TYPES.has(e.type)) continue;
        const rec = { type: e.type, payload: e.payload } as RecordedEvent;
        const id = rec.payload.pending_action_id;
        const g = groups.get(id) ?? { causation: null, events: [] };
        if (rec.type === "PendingActionCreated") g.causation = e.causation_id;
        g.events.push(rec);
        groups.set(id, g);
      }
      for (const [id, g] of groups) {
        try {
          repo.cache.set(id, PendingAction.rehydrate(scope, g.causation, g.events));
        } catch (err) {
          repo.loadProblems.push({ pendingActionId: id, scope, message: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    return repo;
  }

  save(pa: PendingAction): void {
    for (const e of pa.drainEvents()) {
      const draft = {
        type: e.type,
        run_id: null,
        scope: pa.scope,
        device_id: null,
        source: "governance",
        causation_id: e.type === "PendingActionCreated" && pa.causationEventId !== "" ? pa.causationEventId : null,
        subgoal_id: null,
        payload: e.payload,
      } as EventDraft<EventType>;
      this.writer.append(draft);
    }
    this.cache.set(pa.id, pa);
  }

  get(id: string): PendingAction | undefined {
    return this.cache.get(id);
  }

  listPending(now: number): PendingAction[] {
    return [...this.cache.values()].filter((p) => p.status === "pending" && now < p.expiresAt);
  }

  expireDue(now: number): PendingAction[] {
    const expired = [...this.cache.values()].filter((p) => p.expireIfDue(now));
    for (const p of expired) this.save(p);
    return expired;
  }
}
