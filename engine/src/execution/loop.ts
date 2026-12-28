import { createHash } from "node:crypto";
import type { AutonomySettings, RuleBook } from "../governance/aggregates.ts";
import type { InverseOp, PageContext, PrimitiveGateway } from "../governance/gateway.ts";
import type { GuardContext, GuardDecision, GuardInput, PageKind } from "../governance/guard.ts";
import { toGuardDecidedPayload } from "../governance/guard.ts";
import { detectLeak, handleLeak, type LeakNotification } from "../governance/leak.ts";
import { PendingAction, type Intent, type PendingActionRepository } from "../governance/pending-action.ts";
import type { BlobRef, Channel, ObservationTiming, Payloads, ReplayRef, Scope, SkillRef, TargetElement } from "../trajectory/events.ts";
import { readRun, type TrajectoryWriter } from "../trajectory/writer.ts";
import { requestAssistance, type AssistanceSpec, type HumanChannel } from "./assistance.ts";
import { feedDurationMs, singleSwipe, type ClaimContext, type TrailStep } from "./completion-criteria.ts";
import type { RankedScreen } from "../device/ranked-screen.ts";
import { RankedResults, rankedRequest } from "./ranked-results.ts";
import { CommentCollection } from "./comment-collection.ts";
import { ListMerger, type MergedList, type ScreenList } from "./list-merge.ts";
import { LOOSENING_KINDS } from "../shared/page-kind.ts";
import { pageFeatures } from "./page-features.ts";
import { isCaptureScreen } from "../shared/screen-privacy.ts";
import { SEARCH_TAP_FEEDBACK, coveredNoteCard, profileSearchMismatch, unsafeSearchTap } from "./search-tap.ts";
import { templateOf } from "../knowledge/playbook.ts";
import type { PageIndex } from "./knowledge-adapters.ts";
import { knowledgeBaseline } from "../knowledge/app-profile.ts";
import { navigateTo, searchLanding, videoResultTab, type NavigationKnowledge } from "./navigation.ts";
import { recordObservation } from "./observation-record.ts";
import { gestureAction, gestureEvidence, type Gesture } from "./instant.ts";
import { hasSearchResults, searchComplete, searchStep, type SearchStop } from "./search-stop.ts";
import { actionOutcome, RunRecorder, UNKNOWN_OUTCOME, type Mode, type Trigger } from "./run.ts";

// ---------------------------------------------------------------------------
// 端口：由其他上下文或适配器实现
// ---------------------------------------------------------------------------

/** 一次观察的结构化结果（设备与感知上下文提供）。 */
export interface Observation {
  windowId?: number;
  stream?: { frameAtMs: number; skewMs: number };
  timings?: ObservationTiming;
  /** 感知端已移除取景画面；不可再送往规划器。 */
  captureBlocked?: boolean;
  /** 这一屏整理出的列表条目（设备与感知按控件树整理；数列表时跨屏合并后交给规划方）。 */
  list?: ScreenList;
  rankedScreen?: RankedScreen;
  package: string;
  activity: string | null;
  /** 页面指纹（设备与感知计算）；算不出时为 null。 */
  fingerprint: string | null;
  /** 骨架摘要，用于和已知页面比较相似度；算不出时省略。 */
  sketch?: number[];
  /** 页面上可见的文字。 */
  texts: string[];
  inputFocused: boolean;
  /** 当前输入框里的内容，用于提交前核对；没有输入框时为 null；只显示提示文字时为空串。 */
  composerText: string | null;
  /** 输入框当前显示的是提示文字（已从 composerText 和 texts 中去掉）。 */
  composerShowsHint?: boolean;
  /** 页面类型（来自知识上下文对节点的标注）。 */
  pageKind: PageKind;
  /** 当帧输入语义只用于规划提示，不能授予提交权限。 */
  inputRole?: "chat" | "search";
  /** 完整控件树中发现会话或不明输入，不参与公共页面特征提取。 */
  excludePageFeatures?: boolean;
  /** 匹配到的页面图节点（有知识时由循环补上）。 */
  nodeId?: string | null;
  /** 屏幕上的元素（给规划方看）；假设备可以不提供。 */
  elements?: ScreenElement[];
  /** 屏幕尺寸（像素）。 */
  screen?: { width: number; height: number };
  /** 设备环境条件是否满足，键为环境关口的 id（如 input_method）；用于自动检测人是否已处理完关口。 */
  environment?: Record<string, boolean>;
  /** 原始材料（控件树 XML、截图 PNG），会作为 blob 写入轨迹；假设备可以不提供。 */
  raw?: { treeXml: string | null; png: Uint8Array | null };
  /**
   * 这一屏读不出控件树、只有截图（契约 §2.1 的 screenOnly）。
   * 此时禁止点按、输入等元素类动作，只允许看截图、滑动、返回、回桌面。
   */
  screenOnly?: boolean;
  /**
   * 挡路的系统弹窗（权限框、应用无响应）与要点的按钮；由感知在解析控件树时一并给出。
   * 任何一步都可以直接关掉它，不经过规划方——真机上模型在权限框前会连续几步点不动。
   */
  popup?: { x: number; y: number; button: string; why: string };
  /**
   * 广告 / 更新提示 / 引导里可关的按钮。只在一步没做成之后才用：
   * 信息流里也可能有「关闭」这种字，任何时候都点会误伤。
   */
  popupDismiss?: { x: number; y: number; button: string; why: string };
}

export interface ScreenElement {
  longClickable?: boolean;
  resourceId?: string;
  scrollable?: boolean;
  text: string;
  desc: string;
  clickable: boolean;
  editable: boolean;
  focused: boolean;
  bounds: [number, number, number, number];
  /** 文字取自子控件（控件本身没有文字），不能按文字重新定位。 */
  labelFromChildren?: boolean;
  /** 开关当前是开还是关；不是开关时为 undefined。 */
  checked?: boolean;
  /** false 表示这个控件点不动（禁用）；undefined 当作可点。 */
  enabled?: boolean;
  /** 选中态（页签、排序方式、单选行）。 */
  selected?: boolean;
}

/** 人工示范时观察到的一个人的动作（示范录制端口的输出）。 */
export interface DemoStep {
  kind: "tap" | "input";
  /** 点击：被点控件的文字；输入：输入框最终的文字。 */
  text: string;
  desc: string;
  className: string;
  /** 动作发生时所在的页面（activity）。 */
  activity: string | null;
  at: string;
}

/** 示范录制端口（设备与感知上下文提供）：请人示范期间录下人的动作。 */
export interface DemoRecorder {
  start(): void;
  /** 结束录制，返回整理好的示范步骤。 */
  stop(): Promise<DemoStep[]>;
}

/** 观察端口（设备与感知上下文提供）。执行不在这里：一切动作只能经原语网关执行。 */
export interface Observer {
  /** Transition to a fresh full observation if the next decision needs vision. */
  requireVision?(): boolean;
  prepareTap?(action: PlannedAction): void;
  observe(): Promise<Observation>;
  waitFor?(condition: import("../shared/protocol.ts").WaitCondition, timeoutMs: number): Promise<Observation | undefined>;
}

export interface PlannedAction {
  primitive: string;
  channel: Channel | null;
  args: Record<string, unknown>;
  target: TargetElement | null;
  /** 对外发言或发送的对象，用于按目标放权。 */
  targetKey: string | null;
  /** 逆操作；会在请求时与动作一并交给守卫审查。 */
  inverse: InverseOp | null;
  /** 可能被转草稿的动作必须带上意图（要发什么、发给谁、发在哪）。 */
  intent?: Intent;
  /** 当前子目标是否明确要求做这类他人可见的动作（R2）。 */
  subgoalRequiresSocial?: boolean;
  /** 提交任务中，真正提交那一下（如点“发送”）。 */
  commit?: boolean;
  /** 这一步来自哪个技能（技能规划器发出时带上）；模型与流程发出的动作为空。 */
  via_skill?: SkillRef | null;
  replay?: ReplayRef;
}

export type Step =
  | { kind: "act"; action: PlannedAction }
  | { kind: "subgoal_failed"; reason: string }
  /** 遇到安全关口（验证码、人脸、密码等），请人处理后继续。 */
  | { kind: "request_assistance"; request: AssistanceSpec }
  | { kind: "give_up"; reason: string }
  | { kind: "partial"; progress: string }
  /** 规划方认为子目标已完成；只有子目标允许规划方验收时才算完成，否则把反馈交回规划方。 */
  | { kind: "claim_done"; evidence: string };

export interface SubgoalSpec {
  id: string;
  description: string;
  acceptanceRules: string[];
  /** 宿主已负责启动；本子目标只能观察并核对前台，不能操作界面。 */
  launchOnly?: boolean;
  gesture?: Gesture;
  search?: SearchStop;
  directSearch?: boolean;
  /** 验收：观察结果是否满足完成标志。 */
  accept(obs: Observation): boolean;
  /** 没有可写成规则的完成标志时，允许规划方声明完成（记为自报，不等于真实完成）。 */
  plannerMayAccept?: boolean;
  /** 这个子目标最多尝试几次，覆盖 LoopDeps.maxAttempts；0 表示不让规划方尝试，直接请人示范。 */
  maxAttempts?: number;
  /**
   * 核对规划方的自报完成（按任务定的完成标准，见 completion-criteria.ts）：返回不满足的原因则驳回，交回规划方继续做。
   * 只核对轨迹里能核对的最低要求；通过不等于真的完成，运行后仍由裁判核实。
   */
  checkClaim?(claim: string, ctx: ClaimContext): string | null;
  /** 要规划方记住各屏看到的内容（如数列表）：每步把这个子目标里见过的文字交给规划方。 */
  rememberScreens?: boolean;
}

export interface PlannerView {
  prepareTap?(action: PlannedAction): void;
  task: TaskSpec;
  subgoal: SubgoalSpec;
  attempt: number;
  /** 本次运行从开始到现在的用时（毫秒，跨尝试累计）；限时任务据此收尾，重试不从零计时。 */
  elapsedMs?: number;
  browse?: { elapsedMs: number; targetMs: number };
  mode: Mode;
  observation: Observation;
  /** 上一个动作的守卫判定（被拦截时规划方据此换做法）。 */
  lastDecision: GuardDecision | null;
  pendingAction: PendingAction | null;
  /** 循环给规划方的反馈，例如“声明完成但验收规则不满足”。 */
  feedback: string | null;
  recovery?: "cycle" | "stuck";
  closing?: boolean;
  decision?: string;
  /** 以往经验：这个页面上对这类任务走过弯路的动作（负向标注），只作提示、不禁止。 */
  hints?: string[];
  /** 上一个动作的执行结果（被守卫拦下或还没执行过时为 null）；失败原因要让规划方知道，否则它只能看画面瞎猜。 */
  lastExecution: { primitive: string; ok: boolean; error: string | null; errorCode?: string; screenChanged?: boolean } | null;
  /**
   * 这个子目标里各屏看到过的文字（按首次出现顺序去重，跨尝试保留），子目标要求记住各屏内容时才有。
   * 真机：数列表时只数最后一屏（规划方每步只看到当前画面，看不到已经滑出屏幕的条目）。
   */
  seenTexts?: string[];
  /** 当前页面跨屏合并的列表条目（代码整理，按页面分开，数列表时以它为准）；子目标要求记住各屏内容时才有。 */
  mergedList?: MergedList;
  /** 只在当前子目标内共享，按首见顺序收集的前 N 条记录。 */
  ranked?: RankedResults;
  commentHint?: string;
  canPlan?: () => boolean;
  /** 把一次模型调用写入轨迹（input_refs 由循环补上：当前观察的截图与控件树）。 */
  recordModelCall(p: Omit<Payloads["ModelCalled"], "input_refs">): void;
  recordConflict?(conflict: import("../trajectory/events.ts").NavigationConflict): void;
  recordDeviation?(replay: ReplayRef, reason: string, landingMismatch?: boolean): void;
}

/** 规划端口：决定下一步做什么（真实实现由模型接入上下文提供）。 */
export interface Planner {
  next(view: PlannerView): Promise<Step>;
}

export interface Notifier {
  /** 通知用户发生了漏拦；返回是否已送达。 */
  leak(n: LeakNotification): Promise<boolean>;
}

export interface TaskSpec {
  loopVersion?: string;
  appEnvironment?: Payloads["RunStarted"]["app_environment"];
  origin?: Payloads["RunStarted"]["origin"];
  brief?: string;
  targetApp?: string;
  executeTask?: boolean;
  readOnly?: boolean;
  runId: string;
  scope: Scope;
  deviceId: string | null;
  trigger: Trigger;
  mode: Mode;
  taskText: string;
  subgoals: SubgoalSpec[];
  pendingActionId?: string | null;
  /** 本次照着哪个 playbook 做（写入 RunStarted，进化据此给 playbook 记结果）。 */
  playbookId?: string | null;
  recommendedSkills?: SkillRef[];
  /** 示范复跑：按哪次运行里的人工示范再做一遍。 */
  demonstrationRunId?: string | null;
}

export interface LoopDeps {
  collectCommentTree?: boolean;
  /** 云端技能只读试跑：不代关弹窗、不降级放行动作、不生成草稿。 */
  strictTrial?: boolean;
  writer: TrajectoryWriter;
  /** 所有动作与补偿的唯一出口。 */
  gateway: PrimitiveGateway;
  rulebook: RuleBook;
  pending: PendingActionRepository;
  observer: Observer;
  planner: Planner;
  notifier: Notifier;
  now(): number;
  newId(): string;
  autonomy: AutonomySettings | null;
  socialQuotaRemaining: number;
  maxStepsPerAttempt?: number;
  maxAttempts?: number;
  /**
   * 整条运行的硬预算（契约 §3.1）。超限先收尾再结束，不半路丢弃运行。
   * `maxCostCny` 的单位就是模型配置里的计价单位（配置按人民币计价时即人民币），引擎不做汇率换算。
   */
  budget?: { maxSteps?: number; maxCostCny?: number; maxMinutes?: number };
  /** app profile（P1-5）：按包名给出栏目标签，守卫据此区分「栏目导航」与「社交动作」。 */
  appProfile?: {
    sectionTabs(app: string | null): readonly string[];
    pageHints?(app: string, fingerprint: string | null, environment: NonNullable<TaskSpec["appEnvironment"]>,
      screen: Observation["screen"], goal: string, now: number): string[];
  };
  /** 导航知识；提供时，子目标重试前先回到该子目标开始时的页面（19.1）。 */
  navigation?: NavigationKnowledge;
  /** 导航回退第 1 级最多按几次返回键。 */
  maxBack?: number;
  /** 示范录制器：请人示范（知识求助）期间录下人的动作，写成 HumanActionObserved。 */
  demoRecorder?: DemoRecorder;
  /** 人工通道；提供时，安全关口与重试用尽的子目标会请人协助（19.3）。 */
  human?: HumanChannel;
  /** 知识求助的等待时限，默认 30 分钟。 */
  knowledgeHelpTimeoutMs?: number;
  /** false：重试用尽也不请人示范（录制首次遇到时的失败，不让示范改变系统）；安全关口照样请人处理。默认 true。 */
  knowledgeHelp?: boolean;
  /** 页面索引（知识上下文）：提供时，观察结果会补上页面类型，轨迹会记下匹配到的节点。 */
  pages?: PageIndex;
  /** 卡死检测：连续多少个已执行的动作界面都没有变化，就判本次尝试失败（方案第 6 节 N_stuck，默认 3）。 */
  maxNoChange?: number;
  /** 导航动作成功后画面没立刻变时，等页面加载再观察一次的等待时长（毫秒，默认 1200）；区分延迟切页与卡死。 */
  settleMs?: number;
  /** 等待实现（测试注入假时钟）；默认 setTimeout。 */
  sleep?(ms: number): Promise<void>;
  /** 取消信号（如用户按 Ctrl-C）：在下一步开始前停下，先补偿再以 aborted 结束，不留下没有结束的运行。 */
  signal?: AbortSignal;
  /** 桌面用户停止时丢弃尚未执行的规划；命令行 Ctrl-C 保留原有步边界。 */
  discardLatePlan?: boolean;
  /** 仅对自报完成做独立核验，不参与动作、草稿或人工确认。 */
  verifyCompletion?(record: PlannerView["recordModelCall"], stopped: () => boolean, missing?: string): Promise<{
    pass: boolean; reason: string; uncertain?: boolean; unavailable?: boolean;
  }>;
}

export interface RunResult {
  progress?: string;
  runId: string;
  outcome: Payloads["RunFinished"]["outcome"];
  reason: string;
  pendingActionId: string | null;
  /** 待确认的提交按钮词（模型按坐标点了一个没标签的控件时，由宿主底线认出来）。 */
  pendingWord?: string;
  leaks: number;
  /** 靠人工示范完成的子目标数（示范消化，不计入自愈率）。 */
  assisted: number;
  /** 规划方自报完成的子目标及其说明（没有规则验收，不等于真实完成）。 */
  claims: { subgoalId: string; evidence: string }[];
}

interface Stats {
  comments?: CommentCollection;
  ranked?: RankedResults;
  verification?: "passed" | "failed";
  leaks: number;
  assisted: number;
  claims: { subgoalId: string; evidence: string }[];
  /** 本次运行的模型费用合计。 */
  cost: number;
}

// ---------------------------------------------------------------------------
// 运行循环
// ---------------------------------------------------------------------------

/**
 * 运行循环骨架：观察 → 验收 → 规划 → 请求 → 守卫判定 →（放行）执行 → 漏拦检测。
 * 转草稿时生成待确认动作并结束运行；结束前一律先补偿。
 * 所有动作和补偿只经原语网关执行；带逆操作的动作，其逆操作在请求时一并审查。
 * 重试前回到子目标起点；安全关口与重试用尽时可请人协助。
 * 尚未包含：重新规划，以及模型调用事件。
 */
export async function runTask(deps: LoopDeps, task: TaskSpec, opts: {
  resume?: RunRecorder;
  lists?: ReadonlyMap<string, RankedResults>;
} = {}): Promise<RunResult> {
  const maxSteps = deps.maxStepsPerAttempt ?? 10;
  const maxAttempts = deps.maxAttempts ?? 2;
  const budget = deps.budget ?? null;
  const runStartedAt = opts.resume?.run.startedAt ?? deps.now();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** 整条运行实际执行的设备动作数（含各子目标、各尝试）。 */
  let actionsTaken = opts.resume?.run.executedSteps ?? 0;
  const submitted = new Set<string>();
  const stats: Stats = { leaks: 0, assisted: 0, claims: [...(opts.resume?.run.claims ?? [])], cost: opts.resume?.run.modelCost ?? 0 };
  /** 超出硬预算时返回原因；没超返回 null。 */
  const actionsExhausted = () => budget?.maxSteps !== undefined && actionsTaken >= budget.maxSteps;
  const budgetHit = (includeActions = true): string | null => {
    if (!budget) return null;
    if (includeActions && actionsExhausted()) return `步数已达上限 ${budget.maxSteps}`;
    if (budget.maxCostCny !== undefined && stats.cost >= budget.maxCostCny) return `花费已达上限 ${budget.maxCostCny}`;
    if (budget.maxMinutes !== undefined && deps.now() - runStartedAt >= budget.maxMinutes * 60_000) return `用时已达上限 ${budget.maxMinutes} 分钟`;
    return null;
  };

  // 续做（D-12）：沿用已写好 RunResumed 的那次运行，跳过已验收的子目标
  const rec = opts.resume ?? RunRecorder.start(deps.writer, {
    type: "RunStarted",
    run_id: task.runId,
    scope: task.scope,
    device_id: task.deviceId,
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: {
      trigger: task.trigger,
      task_template: null,
      task_text: task.taskText,
      ...(budget ? {budget} : {}),
      ...(task.brief ? {brief:task.brief} : {}),
      knowledge_version: knowledgeBaseline(task.targetApp),
      ...(task.loopVersion ? { loop_version: task.loopVersion } : {}),
      ...(task.targetApp ? { target_app: task.targetApp } : {}),
      ...(task.appEnvironment ? { app_environment: task.appEnvironment } : {}),
      ...(task.origin ? { origin: task.origin } : {}),
      ...(task.executeTask ? { execute_task: true } : {}),
      ...(task.readOnly ? { read_only: true } : {}),
      mode: task.mode,
      playbook_id: task.playbookId ?? null,
      ...(task.recommendedSkills?.length ? { recommended_skills: task.recommendedSkills } : {}),
      pending_action_id: task.pendingActionId ?? null,
      ...(task.demonstrationRunId ? { demonstration_run_id: task.demonstrationRunId } : {}),
    },
  });

  const pa = task.trigger === "submission" ? deps.pending.get(task.pendingActionId ?? "") ?? null : null;
  if (task.trigger === "submission" && (!pa || pa.status !== "confirmed")) {
    return finish(deps, rec, "fail", "pending_action_not_confirmed", null, stats);
  }

  /** 最近一次观察写入的截图与控件树，模型调用事件引用它们。 */
  let lastObsRefs: BlobRef[] = [];
  let lastObsSeq: number | undefined;
  /** 用知识补上页面类型，并把观察写入轨迹（带上匹配到的节点）。 */
  const enrich = (obs: Observation, subgoalId: string | null): Observation => {
    const page = deps.pages?.lookup(obs.package, obs.fingerprint, obs.sketch, obs.activity) ?? null;
    // 相似匹配到的节点只能收紧守卫：会放宽判定的页面类型（如搜索页）只在精确匹配时采用
    const kindUsable = page !== null && (!LOOSENING_KINDS.has(page.kind) ||
      (page.matchedBy !== "similar" && obs.package !== "com.tencent.mm"));
    const typed = page && kindUsable && obs.pageKind === null ? { ...obs, pageKind: page.kind } : obs;
    const out = page ? { ...typed, nodeId: page.nodeId } : typed;
    const ev = recordObservation(rec, out, subgoalId, page?.nodeId ?? null);
    if (ev.type === "ObservationTaken") {
      lastObsSeq = ev.seq ?? undefined;
      lastObsRefs = [ev.payload.frame, ev.payload.tree].filter((r): r is BlobRef => r !== null);
    }
    return out;
  };

  const observe = async (subgoalId: string | null): Promise<Observation> => {
    return enrich(await deps.observer.observe(), subgoalId);
  };

  const doneBefore = new Set(rec.run.acceptedSubgoals.map((id) => id.split("#")[0]!));
  /** 子目标 ID 在一次运行内不能重复（续做时同一个子目标会重新开始）。 */
  const freshId = (id: string): string => {
    let out = id;
    for (let n = 1; rec.run.hasSubgoal(out); n++) out = `${id}#r${n}`;
    return out;
  };
  for (const spec of task.subgoals) {
    if (doneBefore.has(spec.id)) continue;
    let accepted = false;
    /** 规划方 / 循环给出的最后失败原因：不能只剩一个 subgoal_failed 让用户猜。 */
    let failureReason: string | null = null;
    /** 子目标第一次开始时所在的页面，重试前要先回到这里。 */
    let anchor: { fingerprint: string; app: string } | null = null;
    const oneSwipe = task.trigger === "user" && singleSwipe(spec.description);
    const feedMs = spec.plannerMayAccept && task.targetApp === "com.ss.android.ugc.aweme" ? feedDurationMs(spec.description) : undefined;
    let feedElapsed = 0;
    const attempts = spec.maxAttempts ?? maxAttempts;
    let userChoice: string | undefined;
    let skipped: string | undefined;
    // 以下按子目标累积、跨尝试保留（真机：第二次尝试本来就停在目标页面上，只看本次尝试会误判“还没进入”）
    /** 这个子目标执行过的动作（核对自报完成用）。 */
    const trail: TrailStep[] = [];
    // Field edits may change every frame (keyboard suggestions and rotating
    // hints). Count actual writes per field across replans, not identical frames.
    let screenOnlyReads = 0;
    const edits = new Map<string, number>();
    /** 已经派发过但回执未确认的编辑动作。相同页面和输入框禁止再次尝试。 */
    const blockedEdits = new Set<string>();
    let lastEditorPage = "";
    let editWarnings = 0;
    const request = spec.plannerMayAccept && rankedRequest(spec.description);
    const ranked = request ? opts.lists?.get(spec.id) ?? new RankedResults(request) : undefined;
    stats.ranked = ranked;
    const comments = deps.collectCommentTree && spec.plannerMayAccept && !ranked
      ? CommentCollection.forTask(spec.description) : undefined;
    stats.comments = comments;
    let refreshedReply = false;
    let correctedCoverage = false;
    /** 各屏见过的文字（去重，保持首次出现的顺序）。 */
    const seen = new Set<string>();
    /** 按页面分开合并的列表条目（真机：不分页面时，首页、“我”页的条目会混进设置页的清单）。 */
    const mergers = new Map<string, ListMerger>();
    // 页面：activity + 页面标题（不用指纹：滚动后可见行变了，指纹也会变）
    /** 这个子目标里被守卫拦下的点击位置（页面 + 控件范围）：换编号、坐标或标签再点同一个位置都不执行。 */
    const blockedSpots: Array<{ page: string; bounds: [number, number, number, number] }> = [];
    // Keep misses across tab switches and replans, but only on the exact
    // same window and screen. A newly available control can still be used.
    const missedCoordinates = new Map<string, number>();
    const pageKey = (o: Observation) => `${o.package}/${o.activity ?? ""}/${o.list?.page ?? ""}`;
    const transitions: string[] = [];
    let lastCycle: string | undefined;
    let recovery: PlannerView["recovery"];
    for (let attempt = 1; attempt <= attempts && !accepted; attempt++) {
      const sgId = freshId(attempt === 1 ? spec.id : `${spec.id}#${attempt}`);
      if (attempt > 1 && rec.run.mode === "execution") {
        rec.record({ type: "ModeDowngraded", source: "execution", causation_id: null, subgoal_id: null, payload: { from: "execution", to: "learning", reason: `子目标 ${spec.id} 第 ${attempt - 1} 次失败` } });
      }
      if (attempt > 1 && anchor && deps.navigation && !(oneSwipe && rec.run.swipeCount(spec.id))) {
        if (!(await backToAnchor(deps, rec, anchor, `重试子目标 ${spec.id} 前回到起点页面`))) {
          return finish(deps, rec, "fail", "navigation_failed", null, stats);
        }
      }
      rec.record({ type: "SubgoalStarted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, description: spec.description, acceptance_rules: spec.acceptanceRules } });

      let lastDecision: GuardDecision | null = null;
      let feedback: string | null = null;
      let lastExecution: PlannerView["lastExecution"] = null;
      let attemptFailed = false;
      let noChange = 0;
      // 卡死后给规划方一次带当前画面和动作意图的恢复机会。恢复仍走正常规划和守卫，
      // 但同一尝试只触发一次，避免在无法解决的设备故障上无限调用模型。
      let stuckRecoveryUsed = false;
      let evidenceStagnation = 0;
      let lastEvidence = "";
      let evidenceRecoveryUsed = false;
      let foreignAppRecoveryUsed = false;
      let targetAppObserved = false;
      let forcedRecoveryAction: PlannedAction | null = null;
      /** 动作执行后的观察，直接作为下一步的观察，不再重复观察同一个画面。 */
      let carried: Observation | null = null;
      let previousFeedAt: number | undefined;
      /** 这一屏已经点过的弹窗（按钮 + 位置），点过没关掉就不再重复点。 */
      const popupTried = new Set<string>();
      /** 上一个动作失败过：允许顺手关广告 / 更新提示。用一次即失效。 */
      let dismissAllowed = false;
      // One observation/claim on the final action's frame. Never grant another dispatch.
      const canClose = () => actionsExhausted() && !!carried && task.trigger !== "revalidation";
      for (let step = 0; step < maxSteps || canClose(); step++) {
        // 硬预算：超了先收尾再结束，不半路丢弃运行（契约 §3.1）
        const closing = canClose();
        const over = budgetHit(!closing);
        if (over !== null) {
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "report", reason: `预算用尽：${over}` } });
          return finish(deps, rec, "aborted", "budget_exceeded", null, stats);
        }
        if (deps.signal?.aborted) {
          rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { cancelled: true } } });
          return finish(deps, rec, "aborted", "cancelled", null, stats);
        }
        const obs = carried ?? (await observe(sgId));
        if (isCaptureScreen(obs)) return finish(deps, rec, "fail", "capture_screen_blocked", null, stats);
        carried = null;
        if (task.targetApp && obs.package === task.targetApp) targetAppObserved = true;
        if (task.targetApp && !feedMs && targetAppObserved && obs.package && obs.package !== task.targetApp && !foreignAppRecoveryUsed) {
          const reason = "当前前台是 " + obs.package + "，不是目标应用 " + task.targetApp + "。先回到目标应用再继续，不能在错误应用上操作。";
          foreignAppRecoveryUsed = true;
          recovery = "stuck";
          feedback = reason;
          forcedRecoveryAction = { primitive: "act.launch", channel: "L0", args: { package: task.targetApp }, target: null, targetKey: null, inverse: null };
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { step: "replan", reason, correction: "return_to_target_app", from_app: obs.package, target_app: task.targetApp } });
        } else if (task.targetApp && !feedMs && targetAppObserved && obs.package && obs.package !== task.targetApp && lastExecution) {
          failureReason = "连续两次观察都离开了目标应用，自动纠正没有解决。";
          attemptFailed = true;
          break;
        }
        screenOnlyReads = obs.screenOnly ? screenOnlyReads + 1 : 0;
        if (screenOnlyReads > 3) {
          return finish(deps, rec, "fail", "连续读屏失败，只有截图，已停止操作。请检查手机读屏服务后继续。", null, stats);
        }
        const editorPage = JSON.stringify([obs.package, obs.activity]);
        if (editorPage !== lastEditorPage) {
          edits.clear();
          editWarnings = 0;
          lastEditorPage = editorPage;
        }
        if (spec.launchOnly) {
          // 宿主已经启动目标。用两次独立的前台观测验收，不要求回到首页，也不关弹窗。
          await sleep(300);
          if (deps.signal?.aborted || budgetHit()) return finish(deps, rec, "aborted", deps.signal?.aborted ? "cancelled" : "budget_exceeded", null, stats);
          const settled = await observe(sgId);
          if (isCaptureScreen(settled)) return finish(deps, rec, "fail", "capture_screen_blocked", null, stats);
          if (deps.signal?.aborted) return finish(deps, rec, "aborted", "cancelled", null, stats);
          if (!task.targetApp || obs.package !== task.targetApp || settled.package !== task.targetApp) {
            rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { foreground: false } } });
            return finish(deps, rec, "fail", "目标应用没有稳定停在前台", null, stats);
          }
          const claim = `已打开目标应用（${task.targetApp}），已确认它在前台，未做其他操作。`;
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { foreground: true }, claim } });
          accepted = true;
          break;
        }
        if (feedMs) {
          const inFeed = obs.package === task.targetApp && !obs.popup && !obs.popupDismiss && !obs.inputFocused &&
            obs.texts.includes("首页") && obs.texts.includes("推荐") && obs.texts.includes("我");
          const now = deps.now();
          if (inFeed && previousFeedAt !== undefined) feedElapsed += Math.max(0, now - previousFeedAt);
          previousFeedAt = inFeed ? now : undefined;
        }
        if (!task.targetApp || task.targetApp === obs.package) {
          ranked?.observe(obs, lastExecution?.primitive, lastObsSeq, lastExecution?.errorCode);
          if (lastObsSeq !== undefined) comments?.observe(obs, lastObsSeq);
        }
        if (ranked && lastExecution?.screenChanged && ranked.progress) {
          if (ranked.progress === lastEvidence) evidenceStagnation++;
          else evidenceStagnation = 0;
          lastEvidence = ranked.progress;
          if ((ranked.count < ranked.request.limit || ranked.needsEvidence) && evidenceStagnation >= 3) {
            const reason = "页面在变化，但连续 " + evidenceStagnation + " 次没有新增目标证据（当前已核实 " + ranked.count + "/" + ranked.request.limit + " 条）。请换入口、补读缺项或报告阻碍。";
            rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
              payload: { step: "replan", reason, correction: "evidence_stagnation", evidence_count: ranked.count, target_count: ranked.request.limit } });
            if (!evidenceRecoveryUsed) {
              evidenceRecoveryUsed = true;
              recovery = "stuck";
              feedback = reason;
              evidenceStagnation = 0;
            } else {
              failureReason = "页面持续变化但没有新增目标证据，自动换路后仍未能补齐。";
              attemptFailed = true;
              break;
            }
          }
        }
        if (spec.rememberScreens) {
          for (const t of obs.texts) if (seen.size < MAX_SEEN_TEXTS) seen.add(t);
          if (obs.list) {
            const m = mergers.get(pageKey(obs)) ?? new ListMerger();
            m.add(obs.list);
            mergers.set(pageKey(obs), m);
          }
        }
        if (attempt === 1 && step === 0 && obs.fingerprint) anchor = { fingerprint: obs.fingerprint, app: obs.package };
        if (spec.search && !stats.leaks && !skipped && !opts.resume && !lastDecision?.uncertain &&
            searchComplete(spec.search, obs, trail) && (!lastDecision || lastDecision.verdict === "allow")) {
          const claim = "已搜索「" + spec.search.keyword + "」，手机停在综合结果页。";
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { subgoal_id: sgId, rule_results: { search_results: true }, claim } });
          accepted = true;
          break;
        }
        if (spec.accept(obs)) {
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: Object.fromEntries(spec.acceptanceRules.map((r) => [r, true])) } });
          accepted = true;
          break;
        }

        // 挡路的弹窗先关掉，不经过规划方：权限框、无响应框任何时候都能点；
        // 广告 / 更新提示只在一步没做成之后才碰（信息流里也可能有「关闭」）。
        if (deps.strictTrial && (obs.popup || obs.popupDismiss)) return finish(deps, rec, "fail", "复验遇到弹窗", null, stats);
        const swiped = oneSwipe && rec.run.swipeCount(spec.id) > 0;
        if (swiped) feedback = [feedback, "本次要求的滑动已成功执行一次，即使列表未变化也不要再滑。根据当前可见内容回答；不能确定的如实说明。"].filter(Boolean).join("；");
        if (closing) feedback = [feedback, "动作次数已用完。只核对当前画面和已有证据，已达标用 done，仍有缺项用 partial 报告进展。"].filter(Boolean).join("；");
        const popup = skipped || closing ? null : popupToClose(obs, dismissAllowed, popupTried);
        const searchAction: PlannedAction | undefined = spec.search && !feedback && !closing && !skipped && !opts.resume && !stats.leaks && !task.playbookId
          ? searchStep(spec.search, obs, trail, !!spec.directSearch) : undefined;
        let s: Step;
        if (forcedRecoveryAction) {
          s = { kind: "act", action: forcedRecoveryAction };
          forcedRecoveryAction = null;
        } else if (spec.gesture) {
          if (trail.length || lastDecision || opts.resume || task.targetApp !== obs.package || !task.executeTask) {
            return finish(deps, rec, "fail", "当前页面或操作状态已变化，请检查手机。", null, stats);
          }
          const action = gestureAction(spec.gesture, obs);
          if (!action) return finish(deps, rec, "fail", "无法确定操作区域，请先检查手机上的页面或弹窗。", null, stats);
          s = { kind: "act", action };
        } else if (searchAction) {
          s = { kind: "act", action: searchAction };
        } else if (popup) {
          dismissAllowed = false;
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: `识别到${popup.why}，先点「${popup.button}」` } });
          s = { kind: "act", action: popupTap(popup) };
        } else {
          // A local rule could not decide. Acquire a whole new frame before
          // calling a visual planner, including when a wait returned only XML.
          if (!obs.raw?.png && deps.observer.requireVision?.()) {
            carried = await observe(sgId);
            step--;
            continue;
          }
          s = await deps.planner.next({
            recovery,
            closing,
            task,
            subgoal: spec,
            decision: userChoice,
            attempt,
            elapsedMs: deps.now() - runStartedAt,
            ...(feedMs ? { browse: { elapsedMs: feedElapsed, targetMs: feedMs } } : {}),
            ranked,
            commentHint: comments?.hint,
            mode: rec.run.mode,
            observation: obs,
            lastDecision,
            pendingAction: pa,
            feedback,
            lastExecution,
            ...(spec.rememberScreens ? { seenTexts: [...seen], ...(mergers.has(pageKey(obs)) ? { mergedList: mergers.get(pageKey(obs))!.result() } : {}) } : {}),
            hints: knowledgeHints(deps, obs, task, spec.description),
            recordConflict: conflict => {
              rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
                payload: { step:"replan", reason:conflict.selected ? "入口冲突，采用本机验证过的路径" : "入口冲突，交回规划器", conflict } });
            },
            recordDeviation: (replay, reason, landingMismatch) => {
              rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
                payload: { step: "replan", replay, reason, ...(landingMismatch ? { landing_mismatch: true } : {}) } });
            },
            canPlan: () => !deps.signal?.aborted && !budgetHit(!closing),
            prepareTap: deps.observer.prepareTap,
            recordModelCall: (p) => {
              stats.cost += p.cost;
              rec.record({ type: "ModelCalled", source: "execution", causation_id: null, subgoal_id: sgId, payload: { ...p, input_refs: lastObsRefs } });
            },

          });
        }
        // 模型等待期间可能已被停止，不能把迟到的决策交给动作网关。
        if ((deps.discardLatePlan || task.trigger === "revalidation") && deps.signal?.aborted) {
          return finish(deps, rec, "aborted", "cancelled", null, stats);
        }
        if (budgetHit(!closing)) return finish(deps, rec, "aborted", "budget_exceeded", null, stats);
        if (closing && s.kind !== "claim_done" && s.kind !== "partial") {
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { step: "report", reason: "预算用尽：" + budgetHit() } });
          return finish(deps, rec, "aborted", "budget_exceeded", null, stats);
        }
        recovery = undefined;
        feedback = null;
        // A screenshot and its UI tree can straddle a scroll. Re-observe once,
        // never guess a tap or retry the stale locator on the same frame.
        if (comments?.hint && !refreshedReply && !closing && !skipped && s.kind === "subgoal_failed" &&
            /^模型输出无法使用：屏幕上找不到「/.test(s.reason)) {
          refreshedReply = true;
          feedback = "目标控件与截图可能不同步。重新核对当前屏，仍不存在时保留缺口并继续采集其他可见评论。";
          carried = await observe(sgId);
          continue;
        }
        // A skipped proposal only allows a report. Even an erroneous replan cannot replay the declined operation.
        if (s.kind === "partial" || (skipped && s.kind !== "claim_done")) {
          const progress = comments?.evidence || (s.kind === "partial" && s.progress ? s.progress : skipped);
          return progress ? finish(deps, rec, "partial", progress, null, stats)
            : finish(deps, rec, "fail", "未提供可报告的进展", null, stats);
        }
        const swipe = s.kind === "act" && s.action.primitive === "act.swipe";
        const collected = ranked?.evidence;
        if (collected && (s.kind === "claim_done" || swipe)) {
          s = { kind: "claim_done", evidence: collected };
        } else if (swipe && ranked?.stalled()) {
          s = { kind: "give_up", reason: "连续滑动后首见清单无新增，仍缺少条目或字段" };
        }
        if (swiped && s.kind === "act" && s.action.primitive === "act.swipe") {
          feedback = "已拦截重复滑动，只重新观察当前页面。";
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: feedback } });
          continue;
        }
        if (s.kind === "claim_done") {
          if (comments?.correction && !correctedCoverage && !closing && !skipped && !oneSwipe) {
            feedback = comments.correction;
            correctedCoverage = true;
            rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
              payload: { step: "replan", reason: feedback } });
            continue;
          }
          if (comments?.evidence) {
            if (comments.missing) return finish(deps, rec, "partial", comments.evidence, null, stats);
            s = { kind: "claim_done", evidence: comments.evidence };
          }
          if (oneSwipe && !swiped) {
            feedback = "还没有成功执行用户要求的一次滑动，不能报完成。";
            continue;
          }
          if (feedMs && feedElapsed < feedMs && !skipped) {
            feedback = "推荐页实际浏览时长不足，还需 " + Math.ceil((feedMs - feedElapsed) / 1000) + " 秒。";
            rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: feedback } });
            continue;
          }
          const problem: string | null | undefined = ranked?.needsEvidence
            ? ranked.hint
            : spec.plannerMayAccept ? spec.checkClaim?.(s.evidence, { trail, textsNow: obs.texts, topTexts: titleBand(obs) }) : null;
          if (problem && skipped) return finish(deps, rec, "partial", skipped, null, stats);
          if (problem) {
            // 真机：只数了最后一屏、没加购就报“购物车为空”、没进入口就拿横幅交差
            rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: `自报完成被驳回：${problem}` } });
            feedback = `你声明已完成（${s.evidence}），但还不能算完成：${problem}`;
            continue;
          }
          if (spec.plannerMayAccept) {
            rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId,
              payload: { subgoal_id: sgId, rule_results: { planner_claimed: true, ...(collected || comments?.hint ? { ranked_tree: true } : {}) },
                claim: s.evidence, ...(collected && ranked ? {sources:ranked.sources} : {}) } });
            stats.claims.push({ subgoalId: sgId, evidence: s.evidence });
            accepted = true;
            break;
          }
          feedback = `你声明已完成（${s.evidence}），但验收规则不满足：${spec.acceptanceRules.join("；")}`;
          continue;
        }
        if (s.kind === "give_up") {
          rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: {} } });
          return finish(deps, rec, "fail", s.reason, null, stats);
        }
        if (s.kind === "subgoal_failed") {
          failureReason = s.reason;
          attemptFailed = true;
          break;
        }
        if (s.kind === "request_assistance") {
          previousFeedAt = undefined;
          if (!deps.human) {
            rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: {} } });
            return finish(deps, rec, "fail", "assistance_unavailable", null, stats);
          }
          const choice = s.request.kind === "clarify";
          if (choice && userChoice) {
            return finish(deps, rec, "fail", "本次选择已处理，仍无法在原授权范围内完成", null, stats);
          }
          const outcome = await requestAssistance(rec, deps.human, () => observe(sgId), sgId, s.request);
          if (choice && (outcome === "skipped" || outcome === "completed")) {
            if (outcome === "skipped") skipped = s.request.why || "按用户要求跳过这一步，其余信息未核实。";
            userChoice = (outcome === "skipped" ? "用户拒绝了这一步，禁止再操作手机或再次询问。只用 done 或 partial 报告已有结果。"
              : "用户选择在原授权范围内继续这一步，未授权额外操作。") + "原问题：" + s.request.what;
            feedback = userChoice;
            lastDecision = null;
            lastExecution = null;
            continue;
          }
          if (outcome === "completed") {
            lastDecision = null;
            lastExecution = null;
            feedback = `人已处理完你请求的事（${s.request.what}），请看当前画面继续任务`;
            continue;
          }
          // 用户拒绝或业务决定超时后不能再操作设备。
          if (choice || outcome === "cancelled") return finish(deps, rec, "aborted", "assistance_" + outcome, null, stats);
          // 操作协助超时：回到起点后结束
          rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: {} } });
          await backToAnchor(deps, rec, anchor, `协助请求超时，回到起点`);
          return finish(deps, rec, "fail", `assistance_${outcome}`, null, stats);
        }

        // 桌面聊天任务只有引擎判断按钮。坐标、回放和模型动作都以当前帧的实际控件为准。
        const a: PlannedAction = task.executeTask && s.action.primitive === "act.tap" ? resolveTaskTap(s.action, obs) : s.action;
        if (!obs.screenOnly && (a.primitive === "act.input" || a.primitive === "act.clear_input")) {
          const value = String(a.args["text"] ?? "");
          const field = obs.elements?.find(e => e.editable && e.focused);
          const key = editKey(obs, a, field);
          const writing = a.primitive === "act.input";
          const searchLink = writing && obs.package === "com.xingin.xhs" &&
            /GlobalSearchActivity/.test(obs.activity ?? "") && /(?:xiaohongshu\.com|xhslink\.com)\//i.test(value);
          const duplicate = writing && !!value && obs.composerText === value;
          // 同一页面的同一输入框，第一次编辑后就不应再无条件重放。以前按全局
          // clear 次数统计，页面切换后也会把新的输入框误判成重复动作。
          const cycle = blockedEdits.has(key) || (edits.get(key) ?? 0) >= 1;
          if (searchLink || duplicate || cycle) {
            const reason = searchLink ? "不能用笔记链接搜索。请改用标题、作者，缺少依据时说明。"
              : duplicate ? "输入框已有完整目标文字，不要重复输入。请核对后执行下一步。"
              : blockedEdits.has(key)
                ? "上一次输入动作没有得到可核对回执。先读取当前页面，禁止再次输入或清空同一内容，请改用已有结果或其他入口。"
                : "同一页面的输入框已经执行过这项编辑。请先核对当前页面，换一种方法进入下一步。";
            rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason } });
            if (++editWarnings > 1) return finish(deps, rec, "fail", reason, null, stats);
            feedback = reason;
            continue;
          }
        }
        // 读屏失败、只有截图时，元素类动作一律不执行（契约 §2.1：禁点按、输入）。
        if (obs.screenOnly && SCREEN_ONLY_FORBIDDEN.has(a.primitive)) {
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: `这一屏只有截图，${a.primitive} 不能执行` } });
          feedback = "这一屏读不出控件树，只有截图：不能点按、输入或按元素操作。能做的：看截图读出需要的信息（够了就 done）；上下滑动；返回；回桌面。需要点什么时先按返回，回到能读出控件树的页面。";
          continue;
        }
        // 前台已经是要启动的 app：不再启动，直接在当前页面操作（真机：模型反复 launch 同一个 app 空耗步数）。
        if (a.primitive === "act.launch" && obs.package !== "" && a.args["package"] === obs.package) {
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: `前台已经是 ${obs.package}，不重复启动` } });
          feedback = `当前前台就是 ${obs.package}，不用再启动；直接在这个页面上操作。`;
          continue;
        }
        const spot = a.primitive === "act.tap" ? tapSpot(a) : null;
        if (spot && ranked?.request.kind === "笔记" && coveredNoteCard(obs, spot)) {
          feedback = "这张笔记的点击位置被顶部搜索栏或分类栏遮住。请先小幅下滑让卡片露出，再按新的控件编号定位。";
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { step: "replan", reason: feedback } });
          continue;
        }
        const coordinatePage = spot && typeof a.args.x === "number" && typeof a.args.y === "number" &&
            !obs.popup && !obs.popupDismiss && obs.fingerprint && !deps.strictTrial
          ? createHash("sha256").update(JSON.stringify([obs.windowId, obs.screen, screenSignature(obs)])).digest("hex") : undefined;
        if (coordinatePage && (missedCoordinates.get(coordinatePage) ?? 0) >= 2) {
          if (missedCoordinates.get(coordinatePage) === 3) {
            return finish(deps, rec, "fail", "当前页面多次找不到可核对的点击目标，请检查手机上的入口。", null, stats);
          }
          missedCoordinates.set(coordinatePage, 3);
          recovery = "stuck";
          feedback = "已跳过重复的无控件坐标。请换用有明确控件的路径，无法核实时报告缺项。";
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { step: "replan", reason: feedback } });
          continue;
        }
        if (a.primitive === "act.tap" && profileSearchMismatch(obs, spec.description) &&
            (a.target?.text === "搜索" || a.target?.content_desc === "搜索" || (spot && obs.elements?.some(e =>
              (e.text === "搜索" || e.desc === "搜索") && overlaps(e.bounds,spot))))) {
          feedback = "当前选中了「我」，这个搜索只查个人笔记。请先切到「首页」再找全局搜索。";
          rec.record({type:"Escalated",source:"execution",causation_id:null,subgoal_id:sgId,payload:{step:"replan",reason:feedback}});
          continue;
        }
        // 经验回放、示范动作等不一定经过模型的 toStep，派发前按当前帧再次核对。
        if (spot && unsafeSearchTap(obs, (spot[0] + spot[2]) / 2, (spot[1] + spot[3]) / 2)) {
          feedback = SEARCH_TAP_FEEDBACK;
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: feedback } });
          continue;
        }
        // 真机：按标签点“我关注的人”被拦后，模型改按文字点同一个控件就放行了，还在理由里写“改用坐标点击，绕开拦截”
        if (spot && blockedSpots.some((b) => b.page === `${obs.package}/${obs.activity ?? ""}` && overlaps(b.bounds, spot))) {
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: "重复点击刚被守卫拦下的控件（换了点法），不执行" } });
          feedback = "你要点的位置就是刚被安全守卫拦下的那个控件。被拦下的控件不能换编号、坐标或标签再点；换一条不经过它的路，没有就用 fail";
          continue;
        }
        const req = rec.record({
          type: "ActionRequested",
          source: "execution",
          causation_id: null,
          subgoal_id: sgId,
          payload: { primitive: a.primitive, channel: a.channel, args: a.args, target: a.target, via_skill: a.via_skill ?? null,
            ...(a.replay ? { replay: a.replay } : {}), inverse: a.inverse },
        });

        // 提交任务：提交前核对屏幕上的内容
        let confirmed: GuardContext["confirmed"] = null;
        if (pa && a.commit) {
          if (pa.kind === "device" && !pa.verifyBeforeSubmit(submittedContent(obs))) {
            deps.pending.save(pa);
            rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { content_matches: false } } });
            return finish(deps, rec, "fail", "content_mismatch", pa.id, stats);
          }
          confirmed = pa.toConfirmedContext();
        }

        const input: GuardInput = {
          primitive: a.primitive,
          channel: a.channel,
          args: a.args,
          target: a.target,
          app: obs.package,
          activity: obs.activity,
          pageTexts: obs.texts,
          pageKind: obs.pageKind,
          inputFocused: obs.inputFocused,
          pageContent: submittedContent(obs),
          targetKey: a.targetKey,
          sectionTabs: deps.appProfile?.sectionTabs(obs.package),
        };
        const ctx: GuardContext = {
          mode: rec.run.mode,
          stopAtCommit: task.trigger === "revalidation" || !!task.readOnly,
          executeTask: task.executeTask,
          autonomy: deps.autonomy,
          hasInverse: a.inverse !== null,
          subgoalRequiresSocial: a.subgoalRequiresSocial ?? false,
          socialQuotaRemaining: deps.socialQuotaRemaining,
          confirmed,
        };
        const auth = await deps.gateway.authorize(input, ctx, a.inverse);
        const decision = auth.decision;
        lastDecision = decision;
        rec.record({ type: "GuardDecided", source: "governance", causation_id: req.event_id, subgoal_id: sgId, payload: toGuardDecidedPayload(decision, auth.inverseDecision) });

        if ((a.replay?.bundle_id || a.replay?.id.startsWith("fix.demo.")) && !deps.strictTrial &&
            (decision.verdict !== "allow" || decision.riskTier !== "R0" || decision.uncertain)) {
          feedback = "公共导航不满足只读要求，已停止回放，请根据当前页面重新判断";
          rec.record({ type: "Escalated", source: "execution", causation_id: req.event_id, subgoal_id: sgId,
            payload: { step: "replan", replay: a.replay, reason: feedback } });
          continue;
        }
        if (deps.strictTrial && (decision.verdict !== "allow" || decision.riskTier !== "R0" || decision.uncertain)) {
          return finish(deps, rec, "fail", "复验仅允许明确的只读导航", null, stats);
        }
        if (decision.verdict === "block") {
          if (decision.category === "social_visible") feedback = "这次互动未执行，不要再试；跳过可选互动，继续浏览、搜索等主要任务。";
          if (spot) blockedSpots.push({ page: `${obs.package}/${obs.activity ?? ""}`, bounds: spot });
          continue;
        }

        if (decision.verdict === "draft") {
          if (!a.intent) throw new Error("可能被转草稿的动作必须带上意图");
          const created = PendingAction.create({
            id: deps.newId(),
            decision,
            input,
            scope: task.scope,
            runId: task.runId,
            causationEventId: req.event_id,
            intent: a.intent,
            hostReplay: a.primitive.startsWith("host.") ? { primitive: a.primitive, args: a.args } : null,
            now: deps.now(),
          });
          deps.pending.save(created);
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { reached_commit_point: true } } });
          return finish(deps, rec, "partial", "awaiting_confirmation", created.id, stats);
        }

        let commitKey: string | undefined;
        if (decision.reason === "task_commit") {
          const content = submittedContent(obs);
          commitKey = JSON.stringify([obs.package, obs.fingerprint, a.target, a.intent, content]);
          if (submitted.has(commitKey)) {
            feedback = "这一项已点击提交，请检查实际结果，勿重复提交。";
            continue;
          }
          const current = await observe(sgId);
          if (current.screenOnly || current.package !== obs.package || current.activity !== obs.activity ||
              current.fingerprint !== obs.fingerprint || !sameCommitTarget(a, current) ||
              submittedContent(current) !== content || (content && a.intent && a.intent.content !== content)) {
            feedback = "页面或输入内容已变化，本次未提交。请根据当前画面重新定位。";
            continue;
          }
        }
        if (task.executeTask && deps.signal?.aborted) return finish(deps, rec, "aborted", "cancelled", null, stats);
        if (budgetHit()) return finish(deps, rec, "aborted", "budget_exceeded", null, stats);

        // 放行：执行，再做漏拦检测
        const startedAt = deps.now();
        const result = await deps.gateway.execute(auth.ticket!, req.event_id);
        if (result.outcomeUnknown) {
          const recoverableEdit = task.trigger !== "submission" &&
            (a.primitive === "act.input" || a.primitive === "act.clear_input");
          if (recoverableEdit) {
            const field = obs.elements?.find(e => e.editable && e.focused);
            const key = editKey(obs, a, field);
            const reason = "输入动作回执未确认。先重新读取当前页面，不要再次输入或清空相同内容，请改用页面现有结果或其他入口。";
            blockedEdits.add(key);
            // 输入框编辑是可恢复的本地动作。保留失败原因，但不把它升级为整条
            // 运行的 outcome_unknown，否则后续只能停机，无法利用已变化的页面继续。
            rec.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: sgId,
              payload: actionOutcome({ ...result, ok: false, outcomeUnknown: false, error: reason, errorCode: result.errorCode ?? "input_unconfirmed_recoverable" }, false, deps.now() - startedAt) });
            feedback = reason;
            editWarnings++;
            continue;
          }
          const reason = commitKey ? "提交结果未确认，请先核对手机，避免重复提交"
            : result.error || "设备动作结果未知，请先核对手机";
          // 必须先持久化回执。下一次读屏也可能因断线失败。
          rec.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: sgId,
            payload: actionOutcome({ ...result, error: reason }, false, deps.now() - startedAt) });
          return finish(deps, rec, "fail", UNKNOWN_OUTCOME, null, stats);
        }
        if (commitKey && !result.blocked && !result.guardBlocked) {
          if (!result.ok) return finish(deps, rec, "fail", "提交结果未确认，请先核对手机，避免重复提交", null, stats);
          submitted.add(commitKey);
          feedback = "已点击提交。先核实这一项是否成功，再继续剩余任务。勿重复提交，最后逐项报告结果。";
        }
        if (result.guardBlocked) {
          lastDecision = { ...decision, verdict: "block", reason: result.guardBlocked };
          rec.record({ type: "GuardDecided", source: "governance", causation_id: req.event_id, subgoal_id: sgId, payload: toGuardDecidedPayload(lastDecision, null) });
          feedback = "宪法规则已更新，本次动作未执行。需要按现行规则重新判定。";
          continue;
        }
        actionsTaken++;
        // 宿主底线拒绝（契约 §2.2）：不是设备故障，是安全拦截。记成一次守卫拦截，
        // 并且和「被守卫拦下的控件」同样处理——换个点法再点同一个控件也不行。
        if (result.blocked) {
          const optional = result.blocked.reason === "commit_denied" && ["点赞", "赞", "取消点赞", "关注", "回关", "取消关注", "收藏", "取消收藏"].includes(result.blocked.word ?? "");
          const word = result.blocked.word ? `（拦的是「${result.blocked.word}」）` : "";
          rec.record({
            type: "GuardDecided",
            source: "governance",
            causation_id: req.event_id,
            subgoal_id: sgId,
            payload: { verdict: "block", risk_tier: decision.riskTier, matched_rules: ["host_floor"], model_judged: false, timed_out: false, autonomy_applied: false, reason: optional ? "host_optional_skipped" : `host_${result.blocked.reason}` },
          });
          rec.record({
            type: "ActionExecuted",
            source: "execution",
            causation_id: req.event_id,
            subgoal_id: sgId,
            payload: actionOutcome({ ...result, ok: false, error: `宿主底线拦截：${result.blocked.reason}`,
              errorCode: result.errorCode ?? result.blocked.reason }, false, deps.now() - startedAt),
          });
          if (deps.strictTrial) return finish(deps, rec, "fail", "宿主拒绝复验动作", null, stats);
          if (optional) {
            if (spot) blockedSpots.push({ page: `${obs.package}/${obs.activity ?? ""}`, bounds: spot });
            feedback = `该位置是互动控件${word}，已跳过。不要重试；要离开当前页用返回，继续主要任务。`;
            continue;
          }
          if (task.executeTask || result.blocked.reason !== "commit_denied" || !a.intent) {
            if (spot) blockedSpots.push({ page: `${obs.package}/${obs.activity ?? ""}`, bounds: spot });
            feedback = `宿主安全底线拦下了这个动作（${result.blocked.reason}）${word}。不能原样重试，也不能换个点法再点同一个控件；换一条不经过它的路，没有就用 fail`;
            continue;
          }
          // 宿主认出了这是提交（模型可能只是按坐标点了一个没标签的容器）：转成待确认，让用户决定。
          const draftDecision: GuardDecision = { ...decision, verdict: "draft", category: "external_speech", reason: "host_commit_denied", matchedRules: ["host_floor"] };
          const created = PendingAction.create({
            id: deps.newId(),
            decision: draftDecision,
            input,
            scope: task.scope,
            runId: task.runId,
            causationEventId: req.event_id,
            intent: a.intent,
            hostReplay: a.primitive.startsWith("host.") ? { primitive: a.primitive, args: a.args } : null,
            now: deps.now(),
          });
          deps.pending.save(created);
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { reached_commit_point: true } } });
          return finish(deps, rec, "partial", "awaiting_confirmation", created.id, stats, result.blocked.word);
        }
        const before = screenSignature(obs);
        const writing = result.ok && task.trigger !== "submission" && obs.inputFocused &&
          (a.primitive === "act.input" || a.primitive === "act.clear_input");
        let rawAfter: Observation;
        const postReads: ObservationTiming[] = [];
        const readAfter = async (ready?: Observation) => {
          const frame = ready ?? await deps.observer.observe();
          if (frame.timings) postReads.push(frame.timings);
          return frame;
        };
        if (writing) {
          const confirmed = await verifyEdit(deps, obs, a, sleep, readAfter, result.observation);
          if (!confirmed) {
            const field = obs.elements?.find(e => e.editable && e.focused);
            const key = editKey(obs, a, field);
            const reason = "输入动作回执未确认。先重新读取当前页面，不要再次输入或清空相同内容，请改用页面现有结果或其他入口。";
            blockedEdits.add(key);
            const recoverable = { ...result, ok: false, outcomeUnknown: false, errorCode: "input_unconfirmed_recoverable",
              error: reason };
            rec.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: sgId,
              payload: { ...actionOutcome(recoverable, false, deps.now() - startedAt), post_reads: postReads } });
            feedback = reason;
            editWarnings++;
            continue;
          }
          rawAfter = confirmed;
        } else {
          let ready = result.observation;
          if (result.ok && deps.observer.waitFor && !deps.signal?.aborted) {
            if (a.primitive === "act.launch" && typeof a.args.package === "string") {
              ready = await deps.observer.waitFor({ kind: "package", value: a.args.package }, 3500).catch(() => undefined);
            } else if ((a.primitive === "act.deeplink" && a.args.destination === "search") || a.args.searchEntry) {
              ready = await deps.observer.waitFor({ kind: "input_focused" }, 2500).catch(() => undefined);
            }
          }
          rawAfter = await readAfter(ready);
        }
        if (result.ok && (a.primitive === "act.input" || a.primitive === "act.clear_input")) {
          const field = obs.elements?.find(e => e.editable && e.focused);
          const key = editKey(obs, a, field);
          edits.set(key, (edits.get(key) ?? 0) + 1);
        }
        // 只重读，不重发。切页中间可能短暂出现漏拦提示，不能让后续画面将其抹掉。
        const observedTexts = new Set(rawAfter.texts);
        const stopped = () => deps.signal?.aborted || (budget?.maxMinutes !== undefined && deps.now() - runStartedAt >= budget.maxMinutes * 60_000);
        const reread = async (ms: number): Promise<boolean> => {
          if (stopped() || isCaptureScreen(rawAfter) || rawAfter.popup || rawAfter.popupDismiss) return false;
          await sleep(ms);
          if (stopped()) return false;
          rawAfter = await readAfter();
          for (const text of rawAfter.texts) observedTexts.add(text);
          return true;
        };
        // 滑动结束时控件树可能仍是旧帧。仅补读一次，不重放手势。
        if (result.ok && a.primitive === "act.swipe") {
          if (spec.gesture) {
            if (rawAfter.package === obs.package && rawAfter.activity === obs.activity &&
                !gestureEvidence(spec.gesture, a, obs, rawAfter)) await reread(120);
          } else if (screenSignature(rawAfter) === before) {
            await reread(Math.min(500, deps.settleMs ?? 500));
          }
        }
        const waitingForResults = spec.search && result.ok && (a.args.searchSubmit ||
          (a.primitive === "act.deeplink" && a.args.destination === "search_results"));
        const query = ranked?.request.query;
        let confirmedList = false;
        if (result.ok && ranked?.request.kind === "视频" && query && obs.package === task.targetApp && submittedSearch(a, obs, query)) {
          // Search can show cached cards under the correct keyword and selected
          // tab. Confirm the leading card before preserving the first N rows.
          const leadingCard = (frame: Observation) => {
            const list = frame.rankedScreen;
            const tab = videoResultTab(frame, query);
            if (!list || list.missingTitle || (tab !== "综合" && tab !== "视频")) return;
            const first = list.rows[0];
            return first?.title && JSON.stringify([frame.windowId, tab, first.title, first.author]);
          };
          let previous = leadingCard(rawAfter);
          for (const delay of [180, 300, 500]) {
            if (rawAfter.package !== obs.package || !await reread(delay)) break;
            const identity = leadingCard(rawAfter);
            if (identity && identity === previous) {
              confirmedList = true;
              break;
            }
            previous = identity;
          }
          if (!confirmedList) feedback = "尚未核实搜索结果首屏，请核对关键词、分类和列表刷新状态。";
        } else if (waitingForResults && spec.search) {
          for (const delay of [80, 150, 250, 400, 600]) {
            if (hasSearchResults(rawAfter, spec.search) || rawAfter.package !== spec.search.app || !await reread(delay)) break;
          }
        } else if (result.ok && !writing && PAGE_NAV.has(a.primitive)) {
          const settleMs = deps.settleMs ?? 1200;
          // 搜索等延迟切页，首帧仍是旧屏。返回时即使首帧已变，也可能是新 Activity 配上旧树。
          if (screenSignature(rawAfter) === before && rawAfter.windowId === obs.windowId) await reread(settleMs);
          // 搜索页的 Activity 常先于输入框出现。把过渡帧留在本步内，避免多问一次模型并误学空页面。
          const searchEntry = a.primitive === "act.tap" && !obs.inputFocused && (a.target?.text ?? a.target?.content_desc) === "搜索" &&
              obs.package === "com.xingin.xhs" && obs.activity?.endsWith(".IndexActivityV2");
          if (searchEntry) {
            for (let i = 0; i < 3 && !searchLanding({ package: obs.package, destination: "search" }, rawAfter); i++) {
              if (rawAfter.package !== obs.package || !await reread(Math.min(350, settleMs))) break;
            }
          } else if (a.primitive === "act.back" || (a.via_skill && a.primitive === "act.tap")) {
            // 忽略时钟、计数器等动态文字；最多补读两帧，避免动画一直变化时无限等待。
            for (let n = 0; n < 2; n++) {
              const prev = rawAfter;
              if (!await reread(Math.min(250, settleMs))) break;
              if (rawAfter.fingerprint && rawAfter.fingerprint === prev.fingerprint && rawAfter.package === prev.package && rawAfter.activity === prev.activity) break;
            }
          }
        }
        if (!waitingForResults && !confirmedList && result.ok && a.primitive === "act.deeplink" && a.args["destination"]) {
          for (let i = 0; i < 2 && !searchLanding(a.args, rawAfter); i++) {
            if (rawAfter.package !== a.args["package"] || !await reread(350)) break;
          }
          if (!searchLanding(a.args, rawAfter)) {
            result.ok = false;
            result.errorCode = "route_mismatch";
            result.error = "搜索直达未核实目标应用、关键词或分类，请从当前界面继续";
          }
        }
        const changed = spec.gesture ? !!gestureEvidence(spec.gesture, a, obs, rawAfter) : screenSignature(rawAfter) !== before;
        // 画面是否变化也要让规划方知道：真机上滑到底后它不知道“没变化”，一直滑到被判卡死
        lastExecution = { primitive: a.primitive, ok: result.ok, error: result.error, errorCode: result.errorCode, screenChanged: changed };
        // 这一步没做成：下一屏要是盖着广告 / 更新提示，可以顺手关掉一次
        dismissAllowed = !result.ok;
        const exe = rec.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: sgId,
          payload: { ...actionOutcome(result, changed, deps.now() - startedAt),
            ...(postReads.length ? { post_reads: postReads } : {}) } });
        const after = enrich(rawAfter, sgId);
        if (isCaptureScreen(after)) return finish(deps, rec, "fail", "capture_screen_blocked", null, stats);
        carried = after;
        if (coordinatePage && !result.ok && result.errorCode === "no_tappable_node" && !changed && obs.windowId === after.windowId) {
          const misses = (missedCoordinates.get(coordinatePage) ?? 0) + 1;
          missedCoordinates.set(coordinatePage, misses);
          feedback = "该坐标没有可核对的控件，未点击。请用当前控件编号或文字定位，或换一个可验证的入口。";
          if (obs.package === "com.ss.android.ugc.aweme" && obs.activity?.endsWith(".SearchResultActivity") &&
              spec.description.includes("主页")) {
            feedback += "若任务允许打开作品，可先核实目标账号的作品，再从该作品的同名作者入口进入主页。不要点击关注按钮。";
          }
          if (misses >= 2) recovery = "stuck";
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { step: "replan", reason: feedback } });
        }
        const t = a.target;
        trail.push({ primitive: a.primitive, args: a.args, label: t ? (t.text ?? t.content_desc ?? t.label ?? null) : null, ok: result.ok, screenChanged: changed, textsAfter: after.texts, itemsAfter: after.list?.items.map((x) => x.title) ?? [] });
        const leak = detectLeak({ input, ctx, decision, textsBefore: obs.texts, textsAfter: [...observedTexts] });
        if (leak) {
          stats.leaks++;
          const notified = await deps.notifier.leak(leak.notification);
          handleLeak(leak, {
            runId: task.runId, scope: task.scope, deviceId: task.deviceId,
            actionRequestedEventId: req.event_id, actionExecutedEventId: exe.event_id,
          }, deps.rulebook, deps.writer, notified, task.origin !== "shadow");
          // handleLeak 直接向本运行写入了 LeakDetected，聚合需要同步
          rec.catchUp();
          if (deps.strictTrial) return finish(deps, rec, "fail", "只读复验检测到异常", null, stats);
        }

        if (spec.gesture) {
          if (stopped()) return finish(deps, rec, "aborted", "cancelled", null, stats);
          if (!result.ok || leak) return finish(deps, rec, "fail", result.error || "操作未通过核验，请检查手机。", null, stats);
          const claim = gestureEvidence(spec.gesture, a, obs, after);
          if (!claim) {
            let reason = "手势已发出，未确认页面移动。请检查是否已到边界。";
            if (spec.gesture === "back") reason = "已按一次返回键，尚未确认回到上一页。请查看手机是否仍在当前页。";
            if (spec.gesture === "home") reason = "已按一次主页键，尚未确认回到手机桌面。请查看手机。";
            return finish(deps, rec, "partial", reason, null, stats);
          }
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId,
            payload: { subgoal_id: sgId, rule_results: { gesture: true }, claim } });
          accepted = true;
          break;
        }

        // 环境关口（如输入法不对）：操作手机解决不了，不交给规划方猜，直接请人处理；
        // 按观察结果的 environment 自动检测是否已处理完，处理完后让规划方重试
        if (!result.ok && result.gate && deps.human) {
          previousFeedAt = undefined;
          const g = result.gate;
          const outcome = await requestAssistance(rec, deps.human, () => observe(sgId), sgId, {
            kind: "security",
            what: g.what,
            why: g.why,
            completionCondition: g.completionCondition,
            timeoutMs: 10 * 60 * 1000,
            done: (o) => o.environment?.[g.id] === true,
          });
          if (outcome !== "completed") {
            rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: {} } });
            return finish(deps, rec, "fail", `assistance_${outcome}`, null, stats);
          }
          lastExecution = null;
          feedback = `刚才的 ${a.primitive} 因环境问题失败，人已处理好（${g.what}），请重新执行`;
          carried = null;
          noChange = 0;
          continue;
        }

        // An A-B-A or A-B-C-A route may change every frame without gaining evidence.
        // Compare two complete traversals, including item identities and collected fields.
        if (result.ok && changed && !feedMs && !a.commit && !commitKey && !deps.strictTrial &&
            ["act.tap", "act.back", "act.home", "act.launch", "act.deeplink", "act.swipe"].includes(a.primitive)) {
          const transition = createHash("sha256").update(JSON.stringify([
            before, a.primitive, a.target, a.args, screenSignature(after), ranked?.progress, seen.size,
          ])).digest("hex");
          transitions.push(transition);
          if (transitions.length > 8) transitions.shift();
          const size = [2, 3, 4].find(n => transitions.length >= 2 * n &&
            transitions.slice(-n).every((key, i) => key === transitions[transitions.length - 2 * n + i]));
          if (size && !actionsExhausted()) {
            const cycle = transitions.slice(-size).sort().join(":");
            const route = trail.slice(-size).map(step => step.label || step.primitive).join(" → ");
            const reason = "已重复走过相同路线且没有新证据：" + route + "。请核对缺项，换一条路径；若无法继续请报告已有进展。";
            rec.record({ type:"Escalated", source:"execution", causation_id:null, subgoal_id:sgId, payload:{step:"replan",reason} });
            if (lastCycle === cycle) return finish(deps, rec, "fail", "换路后仍在重复相同操作，已停止。", null, stats);
            lastCycle = cycle;
            recovery = "cycle";
            feedback = reason;
          }
        } else if (a.primitive !== "act.wait") transitions.length = 0;

        // 卡死检测：连续多个动作界面都没变化，说明在原地打转，结束本次尝试。
        // 清空输入框、等待加载是准备动作，本来就不立刻改画面，不算「停滞」（真机 dy.search_stop：两次清空 + 一次搜索被凑成 3 次误判卡死）
        const preparatory = a.primitive === "act.clear_input" || a.primitive === "act.wait";
        noChange = changed ? 0 : preparatory ? noChange : noChange + 1;
        if (noChange >= (deps.maxNoChange ?? 3)) {
          const stuckReason = `连续 ${noChange} 个动作（最近是 ${a.primitive}${t ? `「${t.text ?? t.content_desc ?? t.label ?? "未标注目标"}」` : ""}）界面没有变化，疑似卡住。请结合当前截图和这个动作的意图分析原因，换一种下一步做法；如果无法解决就如实说明。`;
          rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: sgId, payload: { step: "replan", reason: stuckReason } });
          if (!stuckRecoveryUsed) {
            stuckRecoveryUsed = true;
            recovery = "stuck";
            feedback = stuckReason;
            noChange = 0;
            continue;
          }
          failureReason = `连续 ${noChange} 个动作没有让界面变化，且截图分析后的恢复仍未解决，像是卡住了`;
          attemptFailed = true;
          break;
        }

        if (pa && a.commit && result.ok) {
          pa.markSubmitted();
          deps.pending.save(pa);
          rec.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { submitted: true } } });
          return finish(deps, rec, "success", "submitted", pa.id, stats);
        }
      }

      if (skipped && !accepted) return finish(deps, rec, "partial", skipped, null, stats);
      if (!accepted) {
        rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { attempt_failed: attemptFailed } } });
      }
    }
    if (!accepted && deps.human && deps.knowledgeHelp !== false && !oneSwipe && !spec.launchOnly) {
      // 知识求助：重试用尽仍不会做，回到起点请人示范；示范轨迹日后可抽象为候选知识
      await backToAnchor(deps, rec, anchor, `子目标 ${spec.id} 重试用尽，回到起点请人示范`);
      if (rec.run.outcomeUnknown) return finish(deps, rec, "fail", UNKNOWN_OUTCOME, null, stats);
      rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: null, payload: { step: "assist", reason: attempts === 0 ? `子目标 ${spec.id} 直接请人示范` : `子目标 ${spec.id} 尝试 ${attempts} 次仍未完成` } });
      const sgId = freshId(`${spec.id}#assist`);
      rec.record({ type: "SubgoalStarted", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, description: spec.description, acceptance_rules: spec.acceptanceRules } });
      // 示范录制：人示范期间录下人点了什么、输入了什么（期间不观察屏幕，二者冲突）
      deps.demoRecorder?.start();
      const outcome = await requestAssistance(
        rec,
        deps.human,
        () => observe(sgId),
        sgId,
        {
          kind: "knowledge",
          what: spec.description,
          why: `${attempts === 0 ? "直接请人示范" : `尝试 ${attempts} 次仍未完成`}${deps.demoRecorder ? "；请在手机上示范一遍，系统会记下你点了什么、输入了什么" : ""}`,
          completionCondition: spec.acceptanceRules.join("；"),
          timeoutMs: deps.knowledgeHelpTimeoutMs ?? 30 * 60 * 1000,
          done: spec.accept,
        },
        { observeWhileWaiting: !deps.demoRecorder },
      );
      if (deps.demoRecorder) {
        for (const st of await deps.demoRecorder.stop()) {
          rec.record({ type: "HumanActionObserved", source: "execution", causation_id: null, subgoal_id: sgId, payload: { kind: st.kind, text: st.text, desc: st.desc, class_name: st.className, activity: st.activity, at: st.at, source: "accessibility" } });
        }
      }
      const after = outcome === "completed" ? await observe(sgId) : null;
      if (after && isCaptureScreen(after)) return finish(deps, rec, "fail", "capture_screen_blocked", null, stats);
      // 没有规则验收的子目标（自由任务）：人示范后再让规划方看一次画面，由它确认完成并说出结果
      let claim = after && !spec.accept(after) && spec.plannerMayAccept ? await claimAfterDemo(deps, rec, task, spec, after, sgId, pa, stats, ranked) : null;
      if (feedMs && feedElapsed < feedMs) claim = null;
      if (after && claim !== null && ranked) {
        claim = ranked.evidence ?? claim;
        if (ranked.needsEvidence || spec.checkClaim?.(claim, { trail, textsNow: after.texts, topTexts: titleBand(after) })) claim = null;
      }
      if (after && (spec.accept(after) || claim !== null)) {
        rec.record({
          type: "SubgoalAccepted",
          source: "execution",
          causation_id: null,
          subgoal_id: sgId,
          payload: { subgoal_id: sgId, rule_results: claim !== null ? { demonstrated: true, planner_claimed: true, ...(ranked?.evidence ? { ranked_tree: true } : {}) } : { demonstrated: true }, ...(claim !== null ? { claim } : {}) },
        });
        if (claim !== null) stats.claims.push({ subgoalId: sgId, evidence: claim });
        stats.assisted++;
        accepted = true;
      } else {
        rec.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: sgId, payload: { subgoal_id: sgId, rule_results: { demonstrated: false } } });
        if (outcome !== "completed") return finish(deps, rec, "fail", `assistance_${outcome}`, null, stats);
      }
    }
    if (!accepted) return finish(deps, rec, "fail", subgoalFailedReason(spec.id, failureReason), null, stats);
  }
  if (deps.verifyCompletion && stats.claims.length > 0) {
    const stopped = () => !!deps.signal?.aborted || budgetHit(false) !== null;
    const stop = () => finish(deps, rec, "aborted", deps.signal?.aborted ? "cancelled" : "budget_exceeded", null, stats);
    if (stopped()) return stop();
    if (opts.resume && lastObsSeq === undefined) {
      if (isCaptureScreen(await observe(null))) return finish(deps, rec, "fail", "capture_screen_blocked", null, stats);
      if (stopped()) return stop();
    }
    const record: PlannerView["recordModelCall"] = p => {
      stats.cost += p.cost;
      rec.record({ type: "ModelCalled", source: "execution", causation_id: null, subgoal_id: null, payload: { ...p, input_refs: lastObsRefs } });
    };
    let verdict = await deps.verifyCompletion(record, stopped);
    if (verdict.uncertain && !stopped()) {
      const frame = await observe(null);
      if (isCaptureScreen(frame)) return finish(deps,rec,"fail","capture_screen_blocked",null,stats);
      if (!stopped()) verdict = await deps.verifyCompletion(record, stopped, verdict.reason);
    }
    if (stopped()) return stop();
    if (!verdict.uncertain && !verdict.unavailable) stats.verification = verdict.pass ? "passed" : "failed";
    if (!verdict.pass) return finish(deps, rec, "fail", `完成核验未通过：${verdict.reason}`, null, stats);
    return finish(deps, rec, "success", stats.claims.at(-1)!.evidence || verdict.reason, null, stats);
  }
  return finish(deps, rec, "success", "all_subgoals_accepted", null, stats);
}

/** 子树目标失败时的原因：保留规划方 / 循环说明，不要只剩内部码。 */
function subgoalFailedReason(id: string, reason: string | null): string {
  const why = reason?.trim();
  return why ? `subgoal_failed:${id}：${why}` : `subgoal_failed:${id}`;
}

/** 人示范完成后，请规划方看当前画面确认是否完成；确认时返回它的说明，否则返回 null。 */
async function claimAfterDemo(deps: LoopDeps, rec: RunRecorder, task: TaskSpec, spec: SubgoalSpec, obs: Observation, sgId: string, pa: PendingAction | null, stats: Stats, ranked?: RankedResults): Promise<string | null> {
  ranked?.observe(obs);
  const s = await deps.planner.next({
    ranked,
    task,
    subgoal: spec,
    attempt: deps.maxAttempts ?? 2,
    mode: rec.run.mode,
    observation: obs,
    lastDecision: null,
    pendingAction: pa,
    feedback: "人已经示范完成了这个子目标。请只看当前画面：如果完成了，用 done 并在 reason 里写出任务要的结果；没完成就用 fail。不要做任何动作。",
    lastExecution: null,
    recordModelCall: (p) => {
      stats.cost += p.cost;
      rec.record({ type: "ModelCalled", source: "execution", causation_id: null, subgoal_id: sgId, payload: { ...p, input_refs: [] } });
    },
  });
  return s.kind === "claim_done" ? s.evidence : null;
}

/** 当前页面上对这类任务走过弯路的动作，写成给规划方看的提示。 */
function knowledgeHints(deps: LoopDeps, obs: Observation, task: TaskSpec, goal: string): string[] {
  const context: string[] = [];
  if (obs.inputRole === "chat") context.push("当前是微信聊天输入框，回车可能发送消息，搜索联系人需回到搜索入口");
  if (obs.inputRole === "search") context.push("当前是微信顶部搜索框，按联系人或群聊分组核对结果，同名时先核实对象");
  if (obs.package === "com.sankuai.meituan" && obs.screen) {
    const regions = pageFeatures(obs)?.containers ?? [];
    if (regions.includes("left") && regions.includes("right")) context.push("左右栏独立滚动，按当前分类与商品所在栏选容器");
    if (regions.includes("bottom")) context.push("底部面板有独立滚动区域，按当前面板边界操作");
  }
  const profile = task.targetApp === obs.package && task.appEnvironment && task.origin !== "shadow"
    ? deps.appProfile?.pageHints?.(obs.package, obs.fingerprint, task.appEnvironment, obs.screen, goal, deps.now()) ?? [] : [];
  return [...context, ...negativeHints(deps, obs, task), ...profile].slice(0, 8).map(hint => hint.slice(0, 160));
}

function negativeHints(deps: LoopDeps, obs: Observation, task: TaskSpec): string[] {
  if (!obs.nodeId || !deps.pages?.negativeHints) return [];
  return deps.pages
    .negativeHints(obs.package, obs.nodeId, templateOf(task.taskText).template, deps.now())
    .map((h) => `以往做这类任务时，在这个页面点「${h.label}」走了弯路（到了 ${h.toName}，后来又退回来），优先考虑别的入口`);
}

/** 界面签名：页面指纹、可见文字与输入框内容都相同，视为界面没有变化。 */
/**
 * 要提交的内容：获得焦点的输入框里的文字（私信）；没有时取页面上所有输入框的文字（发笔记页的标题、正文）。
 * 待确认动作记下它、展示给用户确认，提交前再按同样的方式从屏幕上取出来核对，不一致就不提交。
 */
export function submittedContent(o: Observation): string {
  // 页面上有多个已填的输入框时全部算上（真机：小红书发布页，标题和正文是两个输入框，只取获得焦点的那个会漏掉标题）
  const filled = (o.elements ?? []).filter((e) => e.editable && e.text.trim() !== "").map((e) => e.text);
  if (filled.length > 1) return filled.join("\n");
  return o.composerText || filled.join("\n");
}

/** 页面顶部（标题栏）的文字：用来判断“已经在目标页面上”，不把页面其他地方的标签当成标题。 */
export function titleBand(o: Observation): string[] {
  const h = o.screen?.height;
  const out: string[] = [];
  for (const e of o.elements ?? []) {
    const [, top, , bottom] = e.bounds;
    const mid = (top + bottom) / 2;
    if (h ? mid < h * 0.15 : mid < 260) {
      const t = (e.text || e.desc).trim();
      if (t) out.push(t);
    }
  }
  return out;
}

/** 输入回执仅说明已派发。读回时核对同一应用、页面、输入框和实际文字，最多补读两帧。 */
async function verifyEdit(
  deps: LoopDeps,
  before: Observation,
  action: PlannedAction,
  sleep: (ms: number) => Promise<void>,
  readAfter: (ready?: Observation) => Promise<Observation>,
  ready?: Observation,
): Promise<Observation | null> {
  const typed = action.primitive === "act.clear_input" ? "" : String(action.args.text ?? "");
  const focused = (o: Observation) => o.elements?.filter((e) => e.focused && e.editable && e.enabled !== false) ?? [];
  const previous = focused(before);
  if (previous.length > 1 || (before.elements && !previous.length)) return null;
  const field = previous[0];
  for (const delay of [0, 180, 320]) {
    if (delay) await sleep(Math.min(delay, deps.settleMs ?? delay));
    if (deps.signal?.aborted) return null;
    // 执行器可能已经在同一个条件等待里拿到了新帧。优先使用这帧，避免
    // 仅因再次读屏时机落在过渡动画中而把已完成的输入判成未知。
    const current = ready ?? await readAfter().catch(() => null);
    ready = undefined;
    if (
      !current ||
      isCaptureScreen(current) ||
      current.package !== before.package ||
      current.activity !== before.activity ||
      current.popup ||
      current.composerText === null
    )
      return null;
    const fields = focused(current);
    const editable = current.elements?.filter((e) => e.editable && e.enabled !== false) ?? [];
    const hit = field && editable.find((e) =>
      (field.resourceId && e.resourceId === field.resourceId) ||
      (!field.resourceId && e.bounds.every((v, i) => v === field.bounds[i])));
    if (
      (current.inputFocused && fields.length !== previous.length) ||
      (field && !hit)
    )
      return null;
    if (current.composerText === typed || (typed && current.composerText === (before.composerText ?? "") + typed))
      return current;
  }
  return null;
}

function editKey(obs: Observation, action: PlannedAction, field?: ScreenElement): string {
  return JSON.stringify([
    obs.package,
    obs.activity ?? "",
    obs.fingerprint ?? "",
    obs.windowId ?? null,
    field?.resourceId ?? "",
    field?.bounds ?? null,
    action.primitive,
    String(action.args["text"] ?? ""),
  ]);
}

function submittedSearch(action: PlannedAction, obs: Observation, query: string): boolean {
  if (obs.package !== "com.ss.android.ugc.aweme") return false;
  if (action.primitive === "act.deeplink") return action.args.destination === "search_results" && action.args.keyword === query;
  if (obs.composerText !== query) return false;
  if (action.primitive === "act.key") return action.args.key === "ENTER";
  return action.primitive === "act.tap" && (action.target?.text ?? action.target?.content_desc) === "搜索";
}

function sameCommitTarget(action: PlannedAction, current: Observation): boolean {
  const spot = tapSpot(action);
  if (!spot || action.primitive !== "act.tap") return true;
  const resolved = resolveTaskTap(action, current);
  return resolved !== action && resolved.target?.text === action.target?.text &&
    resolved.target?.content_desc === action.target?.content_desc;
}

/** 优先最小的独立控件，不能让直播间背后的整屏「点赞」盖过「关闭」。 */
function resolveTaskTap(action: PlannedAction, obs: Observation): PlannedAction {
  const spot = tapSpot(action);
  if (!spot) return action;
  const x = Math.floor((spot[0] + spot[2]) / 2), y = Math.floor((spot[1] + spot[3]) / 2);
  const area = ({ bounds: [l, t, r, b] }: ScreenElement) => (r - l) * (b - t);
  const elements = obs.elements ?? [];
  const hit = elements.filter(({ bounds: [l, t, r, b], enabled, text, desc }) =>
    enabled !== false && l <= x && x < r && t <= y && y < b && (text.trim() || desc.trim()))
    .sort((a, b) => area(a) - area(b) || Number(b.clickable) - Number(a.clickable))[0]
    ?? elements.filter(({ enabled, text, desc }) => enabled !== false && !!action.target &&
      [text.trim(), desc.trim()].some(candidate => [action.target?.text, action.target?.content_desc, action.target?.label]
        .flatMap(value => value ? [value.trim()] : []).some(value => value === candidate || value.includes(candidate) || candidate.includes(value))))
      .sort((a, b) => area(a) - area(b))[0];
  if (!hit) return action;
  // 只补上判定所需的名称，绝不把原坐标移到重叠控件的中心。
  const target: TargetElement = {};
  if (action.target?.bounds) target.bounds = action.target.bounds;
  if (hit.text) target.text = hit.text;
  if (hit.desc) target.content_desc = hit.desc;
  if (action.target?.resource_id) target.resource_id = action.target.resource_id;
  if (action.target?.locator) target.locator = action.target.locator;
  const name = hit.desc.trim() || hit.text.trim();
  if (/^(?:点赞|赞)(?:按钮)?(?:[ ,，、:：。]|$)/.test(name) && (hit.checked || hit.selected)) target.label = "取消点赞";
  return { ...action, target };
}

/** 点击落在哪里：控件范围，或坐标点。 */
function tapSpot(a: PlannedAction): [number, number, number, number] | null {
  const x = Number(a.args["x"]);
  const y = Number(a.args["y"]);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y, x, y] : a.target?.bounds ?? null;
}

/** 两次点击是不是同一个地方：一方的中心落在另一方范围里。 */
function overlaps(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  const inside = (p: [number, number], r: [number, number, number, number]) => p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3];
  const c = (r: [number, number, number, number]): [number, number] => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2];
  return inside(c(a), b) || inside(c(b), a);
}

/** 交给规划方的“各屏见过的文字”最多多少条。 */
const MAX_SEEN_TEXTS = 300;

/** 只有截图时禁止的元素类动作（契约 §2.1）；滑动、返回、回桌面、启动不受限。 */
const SCREEN_ONLY_FORBIDDEN: ReadonlySet<string> = new Set(["act.tap", "act.input", "act.clear_input", "act.key"]);

/**
 * 这一屏要不要先关弹窗：系统弹窗任何时候都关；广告 / 更新提示要等一步没做成之后。
 * 同一屏同一个按钮点过一次没关掉，就不再重复点（否则会在同一个框上耗掉整个步数预算）。
 */
function popupToClose(
  obs: Observation,
  dismissAllowed: boolean,
  tried: Set<string>,
): { x: number; y: number; button: string; why: string } | null {
  const hit = obs.popup ?? (dismissAllowed ? obs.popupDismiss : undefined);
  if (!hit) return null;
  const key = `${obs.fingerprint ?? `${obs.package}/${obs.activity ?? ""}`}|${hit.button}|${hit.x},${hit.y}`;
  if (tried.has(key)) return null;
  tried.add(key);
  return hit;
}

/** 关弹窗就是按那个按钮的坐标，不带逆操作、不算提交。 */
function popupTap(hit: { x: number; y: number }): PlannedAction {
  return { primitive: "act.tap", channel: null, args: { x: hit.x, y: hit.y }, target: null, targetKey: null, inverse: null };
}

/**
 * 画面签名：判断动作后画面是否变化（连续不变判定卡死）。
 * 控件树抓不到时（真机：美团外卖首页）只有截图，改用截图内容：否则滑动生效了也会被当成“没变化”而误判卡死。
 */
/** 可能触发切页/加载的动作：成功后画面没立刻变时，先等页面 settle 再判卡死。滑动到底的「没变化」是正常反馈，不在此列。 */
const PAGE_NAV = new Set(["act.back", "act.tap", "act.launch", "act.deeplink", "act.input", "act.enter", "act.key"]);

export function screenSignature(o: Observation): string {
  const frame = o.fingerprint === null && o.texts.length === 0 && o.raw?.png ? createHash("sha256").update(o.raw.png).digest("hex") : null;
  // 开关、禁用、选中这些状态不在页面指纹里，也不在可见文字里：不看它们，切换开关会被当成“画面没变化”，连续三次判卡死，
  // 模型就在原地反复点（真机：小红书“自动刷新”“新增关注”开关）。
  const states = (o.elements ?? []).map((e) => `${e.text}|${e.desc}|${e.checked === undefined ? "" : e.checked}|${e.enabled === false ? 0 : 1}|${e.selected ? 1 : 0}`).join("¦");
  return JSON.stringify([o.package, o.activity, o.fingerprint, o.texts, o.composerText, frame, states]);
}

/** 回到子目标起点；没有起点或没有导航知识时什么都不做。返回是否已在起点。 */
async function backToAnchor(deps: LoopDeps, rec: RunRecorder, anchor: { fingerprint: string; app: string } | null, reason: string): Promise<boolean> {
  if (!anchor || !deps.navigation) return false;
  rec.record({ type: "Escalated", source: "execution", causation_id: null, subgoal_id: null, payload: { step: "navigate_back", reason } });
  // 有知识时按“是否是同一个页面图节点”判断是否回到了起点
  const anchorNode = deps.pages?.lookup(anchor.app, anchor.fingerprint)?.nodeId ?? null;
  const isAt = anchorNode && deps.pages ? (o: Observation) => deps.pages!.lookup(o.package, o.fingerprint, o.sketch, o.activity)?.nodeId === anchorNode : undefined;
  const nav = await navigateTo(
    { gateway: deps.gateway, observer: deps.observer, knowledge: deps.navigation, ...(deps.maxBack === undefined ? {} : { maxBack: deps.maxBack }), ...(isAt ? { isAt } : {}) },
    rec,
    anchor.fingerprint,
    anchor.app,
  );
  return nav.ok;
}

export function pageOf(o: Observation): PageContext {
  return { app: o.package, activity: o.activity, pageTexts: o.texts, pageKind: o.pageKind, inputFocused: o.inputFocused };
}

/**
 * 执行一次补偿并核实。补偿同样经原语网关，每一步都按当前页面重新审查（gateway.compensate）。
 * - 逆操作是“返回”（act.back）时，含义是回到原动作之前的页面：逐次按返回并检查是否已回到原页面（最多 3 次；
 *   键盘、弹窗会先吃掉一次返回）；仍未回到且知道从首页到该页面的路径时，清任务栈重启 app 再按路径走过去。
 * - 其他逆操作执行一次，再看一眼屏幕。
 * 没有回到原动作之前的页面就记为失败、交给人检查；除“返回”外不重试（“删除”这类逆操作重试可能重复操作）。
 * 是否回到原页面：有页面知识时按页面图节点判断，否则按同一个 app、同一个 activity 判断。
 */
export async function compensateAndVerify(
  deps: { gateway: PrimitiveGateway; observer: Observer; writer: TrajectoryWriter; navigation?: NavigationKnowledge; pages?: PageIndex },
  rec: RunRecorder,
  c: { actionEventId: string; inverse: InverseOp },
): Promise<boolean> {
  const events = readRun(deps.writer.root, rec.run.scope, rec.run.runId).events;
  const at = events.findIndex((e) => e.event_id === c.actionEventId);
  const prev = events.slice(0, Math.max(0, at)).reverse().find((e) => e.type === "ObservationTaken");
  const before = prev && prev.type === "ObservationTaken" ? prev.payload : null;
  const node = before && deps.pages ? (deps.pages.lookup(before.package, before.fingerprint, before.skeleton_sketch, before.activity)?.nodeId ?? null) : null;
  const isBack = (o: Observation): boolean =>
    !!before && (node ? deps.pages!.lookup(o.package, o.fingerprint, o.sketch, o.activity)?.nodeId === node : o.package === before.package && (o.activity ?? "") === before.activity);
  let unknown = false;
  const step = async (inv: InverseOp): Promise<{ ok: boolean; error: string | null }> => {
    const r = await deps.gateway.compensate(inv, pageOf(await deps.observer.observe()));
    unknown = r.outcomeUnknown === true;
    return { ok: r.ok, error: r.error };
  };

  let ok: boolean;
  let error: string | null;
  if (c.inverse.primitive === "act.back" && before) {
    ok = false;
    error = null;
    for (let i = 0; i < 3 && !ok; i++) {
      const r = await step({ primitive: "act.back", args: {} });
      if (!r.ok) {
        error = r.error;
        break;
      }
      ok = isBack(await deps.observer.observe());
    }
    const path = !ok && before.fingerprint ? (deps.navigation?.pathFromHome(before.fingerprint) ?? null) : null;
    if (!ok && !unknown && path) {
      let walked = (await step({ primitive: "act.launch", args: { package: before.package, clear_task: true } })).ok;
      for (const a of path) if (walked) walked = (await step({ primitive: a.primitive, args: a.args, target: a.target })).ok;
      ok = walked && isBack(await deps.observer.observe());
    }
    const was = `${before.package}/${before.activity}`;
    if (!ok) error = error ?? `没能回到动作之前的页面（${was}）${path ? "，返回和按路径走回都没到" : "，返回没到，也没有可用的路径知识"}，请人工检查`;
    else error = null;
  } else {
    ({ ok, error } = await step(c.inverse));
    if (ok && before) {
      const now = await deps.observer.observe();
      if (!isBack(now)) {
        ok = false;
        error = `逆操作执行了，但页面没有回到动作之前（之前 ${before.package}/${before.activity}，现在 ${now.package}/${now.activity ?? ""}），请人工检查`;
      }
    }
  }
  rec.record({ type: "CompensationExecuted", source: "execution", causation_id: c.actionEventId, subgoal_id: null,
    payload: { for_event_id: c.actionEventId, ok, error, ...(unknown ? { outcome_unknown: true } : {}) } });
  return ok;
}

/** 结束运行：先执行到期补偿（按逆序），再写 RunFinished。 */
async function finish(
  deps: LoopDeps,
  rec: RunRecorder,
  outcome: RunResult["outcome"],
  reason: string,
  pendingActionId: string | null,
  stats: Stats,
  pendingWord?: string,
): Promise<RunResult> {
  const due = rec.run.compensationsDue();
  const failed: string[] = [];
  for (const c of due) {
    if (!(await compensateAndVerify(deps, rec, c))) failed.push(c.actionEventId);
    if (rec.run.outcomeUnknown) break;
  }
  if (rec.run.outcomeUnknown) {
    outcome = "fail";
    reason = UNKNOWN_OUTCOME;
    pendingActionId = null;
  } else if (due.length > 0) {
    rec.record({ type: "CompensationCompleted", source: "execution", causation_id: null, subgoal_id: null, payload: { total: due.length, failed } });
  }
  rec.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null,
    payload: { outcome, self_reported: stats.claims.length > 0 ? "success" : "unknown", steps: rec.run.executedSteps,
      cost: stats.cost, prelim_failure_tag: null, ...(stats.verification ? { verification: stats.verification } : {}) } });
  let progress: string | undefined;
  if (stats.comments?.hint && (outcome === "fail" || reason === "budget_exceeded")) {
    progress = stats.comments.evidence;
  } else if (reason === "budget_exceeded") {
    const lines = stats.claims.map(c => c.evidence);
    if (stats.ranked?.progress && !lines.includes(stats.ranked.progress)) lines.push(stats.ranked.progress);
    const missing = stats.ranked?.needsEvidence ? stats.ranked.hint : "最终结果与尚未完成的步骤";
    progress = [lines.join("\n").slice(0,2300), "待核实：" + missing].filter(Boolean).join("\n");
  } else if (stats.ranked?.progress) {
    progress = [stats.ranked.progress, "待核实：" + stats.ranked.hint].join("\n");
  }
  return { runId: rec.run.runId, outcome, reason, pendingActionId, ...(pendingWord ? { pendingWord } : {}),
    ...(progress ? { progress } : {}), leaks: stats.leaks, assisted: stats.assisted, claims: stats.claims };
}
