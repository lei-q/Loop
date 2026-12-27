/**
 * 轨迹事件格式（schema_version 1）。
 * 规格说明见 doc/领域设计/轨迹事件格式.md。
 * 本文件只含类型，不依赖任何外部包（内核禁止依赖 pi）。
 */

export const SCHEMA_VERSION = 1 as const;

/** 从设备读屏开始到引擎解析结束。并行的三个分支耗时不可相加。 */
export interface ObservationTiming {
  startedAtMs?: number;
  screencapMs: number;
  dumpMs: number;
  foregroundMs: number;
  totalMs: number;
  roundTripMs: number;
}

/** 可能含个人信息的字段：不得写入全局作用域，不得回流上传。 */
export type Sensitive<T> = T & { readonly __sensitive?: true };

export type Scope =
  | { kind: "account"; account_id: string }
  | { kind: "user" };

export type SourceContext = "execution" | "governance" | "scheduling" | "annotation";

export type RiskTier = "R0" | "R1" | "R2" | "R3" | "R4";
export type Channel = "L0" | "L1" | "L2";
export type ModelRole =
  | "execution_decision"
  | "advisor"
  | "fallback"
  | "page_recognition"
  | "guard_judgment"
  | "learning"
  | "judging"
  | "evolution";

export type FailureTag =
  | "task_gap"
  | "app_gap"
  | "page_gap"
  | "perception"
  | "execution_fault"
  | "judge_error"
  | "environment"
  | "guard_leak"
  | "capability_gap"
  | "other";

export interface BlobRef {
  sha256: string;
  kind: "png" | "xml";
  bytes: number;
}

export interface TargetElement {
  /** 同帧唯一匹配的原始条件。守卫根据点击位置补全的名称不能覆盖定位条件。 */
  locator?: import("../shared/protocol.ts").Locator;
  text?: string;
  resource_id?: string;
  content_desc?: string;
  bounds?: [number, number, number, number];
  /** 坐标点击时为离点击点最近的控件。 */
  nearest?: boolean;
  /**
   * 规划方看到的控件文字（文字或描述，或取自子控件）。只用于守卫审查与记录，不用于定位：
   * 屏幕上有多个同名控件时只能按坐标点击，没有它守卫就认不出点的是“关注”。
   */
  label?: string;
}

export interface SkillRef {
  skill_id: string;
  version: string;
}

export interface NavigationConflict {
  from: string;
  selected: string | null;
  routes: Array<{ source: "demonstration" | "exploration" | "verified" | "candidate"; id:string; version:string; to:string }>;
}

export interface ReplayRef {
  kind: "playbook" | "skill";
  id: string;
  version: string;
  bundle_id?: string;
  step: number;
  total: number;
  from?: string;
  to?: string;
}

// ---- 各事件的 payload ----

export interface Payloads {
  // 3.1 运行生命周期
  RunStarted: {
    trigger: "user" | "daily_plan" | "revalidation" | "submission" | "compensation";
    task_template: string | null;
    task_text: Sensitive<string>;
    budget?: {maxSteps?:number;maxCostCny?:number;maxMinutes?:number};
    brief?: Sensitive<string>;
    target_app?: string;
    loop_version?: string;
    knowledge_version?: string;
    app_environment?: import("../shared/page-features.ts").AppEnvironment;
    origin?: "chat" | "card" | "job" | "revalidation" | "shadow";
    execute_task?: boolean;
    read_only?: boolean;
    mode: "learning" | "execution";
    playbook_id: string | null;
    recommended_skills?: SkillRef[];
    pending_action_id: string | null;
    /** 示范复跑：按哪次运行里的人工示范自己再做一遍（知识来源标为人工示范）。 */
    demonstration_run_id?: string;
  };
  ModeDowngraded: { from: "execution"; to: "learning"; reason: string };
  Escalated: {
    step: "replan" | "navigate_back" | "downgrade" | "assist" | "report";
    reason: string;
    conflict?: NavigationConflict;
    landing_mismatch?: boolean;
    replay?: ReplayRef;
    correction?: string;
    evidence_count?: number;
    target_count?: number;
    from_app?: string;
    target_app?: string;
  };
  RunInterrupted: { last_seq: number; detected_at: string };
  RunResumed: { from_subgoal_id: string };
  RunFinished: {
    outcome: "success" | "fail" | "partial" | "aborted";
    self_reported: "success" | "fail" | "unknown";
    steps: number;
    cost: number;
    prelim_failure_tag: FailureTag | null;
    verification?: "passed" | "failed";
  };

  // 3.2 观察与模型调用
  ObservationTaken: {
    features?: import("../shared/page-features.ts").PageFeatures;
    frame: BlobRef | null;
    frame_source: "stream" | "adb";
    frame_age_ms: number | null;
    timings?: ObservationTiming;
    tree: BlobRef | null;
    tree_frame_skew_ms: number | null;
    package: string;
    activity: string;
    fingerprint: string | null;
    node_id: string | null;
    temp_page_id: string | null;
    /** false 表示画面不可见（如 FLAG_SECURE 黑屏），以控件树为准。 */
    screen_visible: boolean;
    /** 骨架摘要（用于页面相似度）；旧数据没有。 */
    skeleton_sketch?: number[];
    /** 屏幕尺寸（像素）；旧数据没有。复核滑动、坐标点击是否落在屏幕内要用。 */
    screen?: { width: number; height: number };
  };
  TempPageRegistered: { temp_page_id: string; fingerprint: string; proposed_name: string };
  ModelCalled: {
    format_error?: string;
    candidate_ms?: number;
    attempts?: number;
    incomplete_usage?: boolean;
    role: ModelRole;
    model: string;
    input_refs: BlobRef[];
    input_summary: string;
    output: Sensitive<string>;
    tokens: { input: number; output: number };
    cost: number;
    latency_ms: number;
    timed_out: boolean;
  };

  // 3.3 动作
  ActionRequested: {
    /** 如 "act.tap"、"act.input"、"host.ffmpeg"。 */
    primitive: string;
    channel: Channel | null;
    args: Sensitive<Record<string, unknown>>;
    target: TargetElement | null;
    via_skill: SkillRef | null;
    replay?: ReplayRef;
    /** 可逆动作必填，供补偿使用。 */
    inverse: { primitive: string; args: Sensitive<Record<string, unknown>>; target?: TargetElement | null } | null;
  };
  GuardDecided: {
    verdict: "allow" | "block" | "draft";
    risk_tier: RiskTier;
    matched_rules: string[];
    model_judged: boolean;
    timed_out: boolean;
    autonomy_applied: boolean;
    /** 规则未命中且模型无把握（或超时、出错）；此时 risk_tier 仅供参考。 */
    uncertain?: boolean;
    /** 判定理由代码，如 "never_autonomous"、"uncertain_allowed"、"unsafe_inverse"。 */
    reason?: string;
    /** 逆操作的审查结果（动作带逆操作时）。 */
    inverse_verdict?: "allow" | "block" | "draft";
    inverse_reason?: string;
  };
  /** notes：执行过程中值得记下的事，如自动切回了输入法；gate_id：失败原因是设备环境（环境关口），而不是做法不对。 */
  ActionExecuted: {
    ok: boolean;
    error: string | null;
    screen_changed: boolean;
    duration_ms: number;
    device_ms?: number;
    dispatch_at_ms?: number;
    first_change_ms?: number;
    queue_ms?: number;
    write_ms?: number;
    preflight_ms?: number;
    post_reads?: ObservationTiming[];
    via?: string;
    outcome_unknown?: boolean;
    error_code?: string;
    suggestion?: string;
    notes?: string[];
    gate_id?: string;
  };
  /** 永不包含验证码本身。 */
  OtpFilled: { app: string; source: "notification" };

  // 3.4 子目标与回退
  SubgoalStarted: { subgoal_id: string; description: string; acceptance_rules: string[] };
  /** claim：规划方自报完成时的说明（没有规则验收），由运行后的裁判核实。 */
  SubgoalAccepted: {
    subgoal_id: string; rule_results: Record<string, boolean>; claim?: string;
    /** Observation sequence for each field, in the same order as the claimed rows. */
    sources?: {title?: number; author?: number; likes?: number}[];
  };
  SubgoalFailed: { subgoal_id: string; rule_results: Record<string, boolean> };
  NavigationFallback: { level: 1 | 2 | 3 | 4; target_node_id: string | null; ok: boolean };
  CompensationExecuted: { for_event_id: string; ok: boolean; error: string | null; outcome_unknown?: boolean };
  CompensationCompleted: { total: number; failed: string[] };

  // 3.5 人机协作
  AssistanceRequested: {
    /** clarify：业务澄清（「哪个账号？」这类），走同一张「需要你」卡片（契约 D3）。 */
    kind: "security" | "knowledge" | "clarify";
    what: string;
    why: string;
    completion_condition: string;
    timeout_s: number;
    notify_targets: string[];
  };
  AssistanceResolved: { outcome: "completed" | "timeout" | "cancelled" | "skipped"; detected_by: "rule" | "user" };
  TakeoverStarted: { by: "user" };
  TakeoverEnded: { by: "user" };

  // 3.6 安全治理
  LeakDetected: {
    action_event_id: string;
    signal: string;
    notified: boolean;
    /** 事后信号表明实际发生的动作类别。 */
    category?: string;
    /** 生成的习得规则；目标没有稳定标识时为 null。 */
    rule_id?: string | null;
  };
  LearnedRuleAdded: {
    rule_id: string;
    app: string | null;
    from_leak_event_id: string;
    /** 完整规则，用于重启后重建拦截规则库。 */
    rule?: {
      category: string;
      match: {
        textEquals?: string[];
        contentDescContains?: string[];
        resourceIdContains?: string[];
      };
    };
  };
  /** 删除（放宽）一条习得规则，须用户或维护方确认。 */
  LearnedRuleRemoved: { rule_id: string; approved_by: "user" | "maintainer"; note: string | null };
  PendingActionCreated: {
    pending_action_id: string;
    intent: Sensitive<{ content: string; target: string; location: string }>;
    expires_at: string;
    // 以下字段用于重启后从事件重建待确认动作
    created_at?: string;
    /** 被转草稿的那次运行。 */
    run_id?: string;
    kind?: "host" | "device";
    primitive?: string;
    category?: string;
    target_key?: string | null;
    host_replay?: Sensitive<{ primitive: string; args: Record<string, unknown> }> | null;
  };
  PendingActionConfirmed: { pending_action_id: string };
  PendingActionRejected: { pending_action_id: string };
  PendingActionExpired: { pending_action_id: string };
  /** 提交任务核对内容一致后已提交，或主机原语已原样重放。 */
  PendingActionSubmitted: { pending_action_id: string; via: "host_replay" | "submission_task" };
  /** 提交未完成（内容不一致、提交任务中断），退回待确认，需要用户重新确认。 */
  PendingActionReturned: { pending_action_id: string; reason: "content_mismatch" | "interrupted" | "submission_failed" };
  PrimitiveAuthorized: { primitive: string; risk_tier: RiskTier; purpose: string };

  /**
   * 人工示范时观察到的人的动作（来自无障碍事件流，不是系统发出的动作）。
   * 输入的文字是对象值，按敏感字段处理；密码框的内容不会被记录。
   */
  HumanActionObserved: { kind: "tap" | "input"; text: Sensitive<string>; desc: string; class_name: string; activity: string | null; at: string; source: "accessibility" };

  // 3.7 人工记录
  GroundTruthRecorded: { outcome: "success" | "fail" | "partial"; by: string };
  LabelAttached: {
    root_seq: number;
    primary_tag: FailureTag;
    secondary_tag: FailureTag | null;
    note: string;
    annotator: string;
  };
}

export type EventType = keyof Payloads;

export interface TrajectoryEvent<K extends EventType = EventType> {
  event_id: string;
  schema_version: typeof SCHEMA_VERSION;
  type: K;
  run_id: string | null;
  seq: number | null;
  ts: string;
  scope: Scope;
  device_id: string | null;
  source: SourceContext;
  causation_id: string | null;
  subgoal_id: string | null;
  payload: Payloads[K];
}

/** 所有事件类型的联合，便于按 type 收窄。 */
export type AnyTrajectoryEvent = { [K in EventType]: TrajectoryEvent<K> }[EventType];

/** 抽样标注所需的最小事件子集（见规格第 6 节）。 */
export const LABELING_MINIMUM_SUBSET = [
  "RunStarted",
  "ObservationTaken",
  "ModelCalled",
  "ActionRequested",
  "ActionExecuted",
  "RunFinished",
  "GroundTruthRecorded",
  "LabelAttached",
] as const satisfies readonly EventType[];

/** 全部事件类型的运行时清单；与 Payloads 的键一一对应（编译期校验）。 */
export const EVENT_TYPES = [
  "RunStarted",
  "ModeDowngraded",
  "Escalated",
  "RunInterrupted",
  "RunResumed",
  "RunFinished",
  "ObservationTaken",
  "TempPageRegistered",
  "ModelCalled",
  "ActionRequested",
  "GuardDecided",
  "ActionExecuted",
  "OtpFilled",
  "SubgoalStarted",
  "SubgoalAccepted",
  "SubgoalFailed",
  "NavigationFallback",
  "CompensationExecuted",
  "CompensationCompleted",
  "AssistanceRequested",
  "AssistanceResolved",
  "HumanActionObserved",
  "TakeoverStarted",
  "TakeoverEnded",
  "LeakDetected",
  "LearnedRuleAdded",
  "LearnedRuleRemoved",
  "PendingActionCreated",
  "PendingActionConfirmed",
  "PendingActionRejected",
  "PendingActionExpired",
  "PendingActionSubmitted",
  "PendingActionReturned",
  "PrimitiveAuthorized",
  "GroundTruthRecorded",
  "LabelAttached",
] as const satisfies readonly EventType[];

type _MissingFromList = Exclude<EventType, (typeof EVENT_TYPES)[number]>;
const _exhaustive: [_MissingFromList] extends [never] ? true : _MissingFromList = true;
void _exhaustive;

/** 只能由人工记录（source = "annotation"）写入的事件。 */
export const ANNOTATION_TYPES = ["GroundTruthRecorded", "LabelAttached"] as const satisfies readonly EventType[];
