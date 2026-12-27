import type { TargetElement } from "../trajectory/events.ts";
import type { GuardContext, GuardDecision, GuardInput, GuardService } from "./guard.ts";

/** 执行器：真正调用 adb 或主机命令（设备与感知上下文提供）。只交给原语网关持有。 */
export interface Executor {
  /**
   * actionId：同一个动作请求在重试时必须复用同一个 id，宿主据此去重（契约 §2.2）。
   * 引擎不给 id 时由执行器自己生成——那意味着这次调用没有重试语义。
   */
  execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null, actionId?: string): Promise<ExecResult>;
}

export interface ExecResult {
  ok: boolean;
  error: string | null;
  /** 派发后未取得可靠回执。停止当前运行，包括补偿和自动续做。 */
  outcomeUnknown?: boolean;
  errorCode?: string;
  suggestion?: string;
  ms?: number;
  dispatchAtMs?: number;
  firstChangeMs?: number;
  control?: { queueMs: number; writeMs: number };
  preflightMs?: number;
  /** Fresh, validated observation returned by the same condition wait. */
  observation?: import("../execution/loop.ts").Observation;
  via?: "ime" | "input" | "paste" | "scrcpy-text" | "scrcpy";
  /** 失败原因是设备环境不满足（如输入法不对），操作手机解决不了，需要人处理；附上关口说明。 */
  gate?: EnvironmentGate;
  /** 执行过程中值得记下的事（如自动切回了输入法），写入 ActionExecuted。 */
  notes?: string[];
  /**
   * 宿主外层安全底线拒绝执行（契约 §2.2）。这不是设备故障：引擎要按一次守卫拦截处理，
   * 换做法或转待确认，不得原样重试——重连后重复点发送就是这么来的。
   */
  blocked?: HostBlock;
  /** 已签发的许可在执行前失效；动作没有交给执行器。 */
  guardBlocked?: "constitution_changed";
}

export interface HostBlock {
  reason: "commit_denied" | "takeover" | "human_only" | "tainted";
  /** 被拒绝的提交词（如「发送」），便于告诉规划方拦的是什么。 */
  word?: string;
  /** 用户确认卡片的 id（宿主侧）。 */
  askId?: string;
}

/**
 * 环境关口：执行器发现的、只能由人处理的环境问题。
 * id 与观察结果的 environment 字段对应，循环据此自动检测人是否已处理完。
 */
export interface EnvironmentGate {
  id: string;
  what: string;
  why: string;
  completionCondition: string;
}

/** 逆操作：撤销一个可逆动作所需执行的动作。 */
export interface InverseOp {
  primitive: string;
  args: Record<string, unknown>;
  target?: TargetElement | null;
}

/** 执行票据：只有由本网关签发、登记过的票据才能执行，且只能用一次；自己构造的票据无效。 */
export class Ticket {
  private constructor() {}
  static issue(): Ticket {
    return new Ticket();
  }
}

export interface Authorization {
  /** 最终判定；逆操作不安全时，即使动作本身可放行也会被改为拦截。 */
  decision: GuardDecision;
  /** 逆操作的审查结果；动作没有逆操作时为 null。 */
  inverseDecision: GuardDecision | null;
  /** 只有最终判定为放行时才有。 */
  ticket: Ticket | null;
}

/** 当前页面信息，用于在补偿时重新审查逆操作。 */
export type PageContext = Pick<GuardInput, "app" | "activity" | "pageTexts" | "pageKind" | "inputFocused">;

/** 补偿时的守卫上下文：按执行模式判定，不放权、不使用已确认的待确认动作。 */
const COMPENSATION_CTX: GuardContext = {
  mode: "execution",
  stopAtCommit: false,
  autonomy: null,
  hasInverse: true,
  subgoalRequiresSocial: false,
  socialQuotaRemaining: 0,
  confirmed: null,
};

/**
 * 原语网关：所有副作用的唯一出口（方案 5.2）。
 * 执行器只由网关持有；任何动作都必须先经 authorize 取得票据，再凭票据执行一次。
 * 补偿同样经过网关，并在执行前按当时的页面重新审查。
 */
export class PrimitiveGateway {
  readonly #guard: GuardService;
  readonly #executor: Executor;
  readonly #issued = new WeakMap<Ticket, { input: GuardInput; used: boolean; generation: number }>();

  constructor(guard: GuardService, executor: Executor) {
    this.#guard = guard;
    this.#executor = executor;
  }

  /**
   * 判定一个动作能否执行。动作带有逆操作时，一并审查逆操作：
   * 逆操作本身不能被放行（例如撤销需要删除内容、需要付款），说明这个动作没法安全撤销，动作被拦截。
   */
  async authorize(input: GuardInput, ctx: GuardContext, inverse: InverseOp | null): Promise<Authorization> {
    const generation = this.#guard.refreshConstitution();
    let decision = await this.#guard.evaluate(input, ctx);
    const inverseDecision = inverse ? await this.#guard.evaluate(inverseInput(inverse, input), COMPENSATION_CTX) : null;
    if (decision.verdict !== "block" && generation !== this.#guard.refreshConstitution()) {
      decision = { ...decision, verdict: "block", reason: "constitution_changed" };
    } else if (decision.verdict === "allow" && inverseDecision && inverseDecision.verdict !== "allow") {
      decision = { ...decision, verdict: "block", reason: "unsafe_inverse" };
    }
    if (decision.verdict !== "allow") return { decision, inverseDecision, ticket: null };
    const ticket = Ticket.issue();
    this.#issued.set(ticket, { input, used: false, generation });
    return { decision, inverseDecision, ticket };
  }

  /** 凭票据执行；票据必须由本网关签发，且只能使用一次。 */
  async execute(ticket: Ticket, actionId?: string): Promise<ExecResult> {
    const entry = this.#issued.get(ticket);
    if (!entry) throw new Error("票据不是由本网关签发的");
    if (entry.used) throw new Error("票据已经用过");
    entry.used = true;
    if (entry.generation !== this.#guard.refreshConstitution()) {
      return { ok: false, error: "宪法规则已更新，执行票据失效", guardBlocked: "constitution_changed" };
    }
    const { primitive, args, target } = entry.input;
    // 重试同一次动作请求要带同一个 actionId：宿主按它去重，重连后不会重复点发送
    return this.#executor.execute(primitive, args, target, actionId);
  }

  /** 执行一次补偿：按当前页面重新审查逆操作，放行才执行。 */
  async compensate(inverse: InverseOp, page: PageContext): Promise<ExecResult & { decision: GuardDecision }> {
    const input: GuardInput = { ...inverseInput(inverse, null), ...page };
    const { decision, ticket } = await this.authorize(input, COMPENSATION_CTX, null);
    if (!ticket) {
      return { ok: false, error: `守卫拒绝了补偿动作：${decision.reason}`, decision };
    }
    const result = await this.execute(ticket);
    return { ...result, decision: result.guardBlocked ? { ...decision, verdict: "block", reason: result.guardBlocked } : decision };
  }
}

function inverseInput(inverse: InverseOp, original: GuardInput | null): GuardInput {
  return {
    primitive: inverse.primitive,
    channel: inverse.target ? "L1" : "L0",
    args: inverse.args,
    target: inverse.target ?? null,
    app: original?.app ?? null,
    activity: original?.activity ?? null,
    pageTexts: original?.pageTexts ?? [],
    pageKind: original?.pageKind ?? null,
    inputFocused: false,
    targetKey: original?.targetKey ?? null,
  };
}
