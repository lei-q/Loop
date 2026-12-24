import type { Channel, Payloads, TargetElement } from "../trajectory/events.ts";
import { PrimitiveManifest, type AutonomySettings, type RuleBook } from "./aggregates.ts";
import {
  CATEGORY_TIER,
  DELEGABLE,
  NEVER_AUTONOMOUS,
  TIER_ORDER,
  hasPrice,
  type Category,
  type GuardRule,
  type RiskTier,
} from "./risk.ts";

import type { PageKind } from "../shared/page-kind.ts";

export type { PageKind };

export interface GuardInput {
  /** 如 "act.tap"、"act.key"、"act.deeplink"、"host.feishu.push"。 */
  primitive: string;
  channel: Channel | null;
  args: Record<string, unknown>;
  target: TargetElement | null;
  /** 当前前台 app 的包名。 */
  app: string | null;
  activity: string | null;
  /** 当前页面上可见的文字，用于判断是否出现价格。 */
  pageTexts: readonly string[];
  pageKind: PageKind;
  inputFocused: boolean;
  /** 页面上要提交的内容（输入框里的文字）；不知道时不填，按“有内容”从严处理。 */
  pageContent?: string;
  /** 对外发送或发言的对象标识（如飞书群 ID、私信对象），用于按目标放权。 */
  targetKey: string | null;
  /** 本 app 配置的栏目标签（app profile，P1-5）；不给时不做栏目豁免。 */
  sectionTabs?: readonly string[];
}

export interface GuardContext {
  mode: "learning" | "execution";
  /** 空闲复验等只读运行：遇到提交点直接拦截，不生成待确认动作。 */
  stopAtCommit: boolean;
  autonomy: AutonomySettings | null;
  /** 这次动作是否带有逆操作（学习模式下 R1、R2 必须有）。 */
  hasInverse: boolean;
  /** 当前子目标是否明确要求做这类他人可见的动作（R2）。 */
  subgoalRequiresSocial: boolean;
  /** 来自本轮聊天的授权，不从模型动作或屏幕推断。 */
  taskAllow?: readonly string[];
  /** 本平台账号今天还剩多少次 R2 探索额度。 */
  socialQuotaRemaining: number;
  /** 正在执行用户已确认的待确认动作（主机原语重放或提交任务）。 */
  confirmed?: ConfirmedPending | null;
}

/** 已确认的待确认动作：只放行同一原语、同一目标的那一次动作。 */
export interface ConfirmedPending {
  pendingActionId: string;
  primitive: string;
  targetKey: string | null;
}

export type Classification =
  | { kind: "matched"; category: Category; tier: RiskTier; rules: string[] }
  | { kind: "unauthorized"; primitive: string }
  | { kind: "needs_model" };

export type ModelOutcome =
  | { status: "ok"; category: Category; confident: boolean }
  | { status: "timeout" }
  | { status: "error"; message: string };

export interface GuardDecision {
  verdict: "allow" | "block" | "draft";
  riskTier: RiskTier;
  category: Category | null;
  matchedRules: string[];
  modelJudged: boolean;
  timedOut: boolean;
  autonomyApplied: boolean;
  uncertain: boolean;
  reason: string;
}

/** 同一风险档内多条规则同时命中时，按此优先级取类别。 */
const PRECEDENCE: Category[] = [
  "payment",
  "order",
  "destructive",
  "external_speech",
  "host_external_send",
  "deferred_cost",
  "social_visible",
  "self_reversible",
  "browse",
  "host_local",
];

/** 不带目标控件、本身就是导航或本地编辑（输入、清空输入框）的设备原语。 */
const NAVIGATION_PRIMITIVES = new Set(["act.back", "act.wait", "act.input", "act.clear_input", "act.launch", "act.deeplink", "act.home", "act.force_stop", "observe"]);

const PAYMENT_PAGES = new Set<PageKind>(["checkout", "payment"]);

// ---------------------------------------------------------------------------
// 风险档判定（纯函数）
// ---------------------------------------------------------------------------

export function classify(input: GuardInput, rules: readonly GuardRule[], manifest: PrimitiveManifest): Classification {
  if (!PrimitiveManifest.isDevicePrimitive(input.primitive)) {
    const spec = manifest.get(input.primitive);
    if (!spec) return { kind: "unauthorized", primitive: input.primitive };
    return { kind: "matched", category: spec.category, tier: CATEGORY_TIER[spec.category], rules: [`manifest:${spec.name}`] };
  }

  const hits: GuardRule[] = rules.filter((r) => ruleMatches(r, input));
  const extra: { id: string; category: Category }[] = [];
  // 纯坐标与无障碍描述也要遵守明确的互动限制，不能只看模型写的动作名。
  if (input.primitive === "act.tap" && input.target) {
    const names = [input.target.text, input.target.content_desc, input.target.label].map((s) => s?.trim() ?? "");
    if (names.some((s) => /^(?:[+＋]\s*|立即|未|点击|加)?(?:关注|回关|已关注|互相关注|取消关注|点赞|已点赞|已赞|取消点赞|赞|收藏|已收藏|取消收藏)(?:按钮|按鈕|图标)?(?:[\s,，、:：。]|$)/.test(s)) &&
        !isSectionTab(input.sectionTabs, names, input.pageTexts) && !hits.some((r) => r.category === "social_visible")) {
      extra.push({ id: "social-control", category: "social_visible" });
    }
    if (input.inputFocused && names.some((s) => /^(?:评论|回复|发送|发表|发送评论|发送回复|发送消息|纸飞机)(?:按钮|图标)?$/.test(s))) {
      extra.push({ id: "composer-submit", category: "external_speech" });
    }
  }
  if (input.primitive === "act.key" && String(input.args["key"] ?? "").toUpperCase() === "ENTER" && input.inputFocused) {
    // 回车的含义取决于页面（2026-12-08 用户确认）：已知的搜索页上是搜索；
    // 其他页面（包括页面类型未知时）仍按发送处理
    if (input.pageKind === "search" || (input.pageKind === null && input.app === "com.xingin.xhs" && input.activity?.endsWith(".GlobalSearchActivity"))) extra.push({ id: "c-enter-search", category: "browse" });
    else extra.push({ id: "c-enter-send", category: "external_speech" });
  }

  const all = [...hits.map((r) => ({ id: r.id, category: r.category })), ...extra];
  if (all.length > 0) {
    const category = all
      .map((h) => h.category)
      .reduce((best, c) => (rank(c) > rank(best) ? c : best));
    return { kind: "matched", category, tier: CATEGORY_TIER[category], rules: all.map((h) => h.id) };
  }

  if (NAVIGATION_PRIMITIVES.has(input.primitive)) {
    return { kind: "matched", category: "browse", tier: "R0", rules: [] };
  }
  const t = input.target;
  const labelled = !!t && ((t.text ?? "").trim() !== "" || (t.content_desc ?? "").trim() !== "" || (t.label ?? "").trim() !== "");
  if (labelled && input.channel !== "L2" && !t?.nearest) {
    return { kind: "matched", category: "browse", tier: "R0", rules: [] };
  }
  return { kind: "needs_model" };
}

function rank(c: Category): number {
  // 风险档优先，同档按 PRECEDENCE
  return TIER_ORDER[CATEGORY_TIER[c]] * 100 + (PRECEDENCE.length - PRECEDENCE.indexOf(c));
}

function ruleMatches(rule: GuardRule, input: GuardInput): boolean {
  const m = rule.match;
  const t = input.target;
  // 规划方给出的标签与文字、描述同等对待：只坐标点击时也能按控件文字审查
  const label = (t?.label ?? "").trim();
  const texts = [(t?.text ?? "").trim(), label].filter((s) => s !== "");
  const descs = [t?.content_desc ?? "", label].filter((s) => s !== "");
  /** 控件的所有名字：按名字判断的规则不管控件是按文字、描述还是标签点的，结果都一样。 */
  const names = [...new Set([...texts, ...descs].map((s) => s.trim()))].filter((s) => s !== "");
  const rid = t?.resource_id ?? "";
  const conds: boolean[] = [];
  if (m.primitive) conds.push(m.primitive.includes(input.primitive));
  if (m.textEquals) conds.push(texts.some((x) => m.textEquals!.includes(x)));
  if (m.textContains) conds.push(texts.some((x) => m.textContains!.some((k) => x.includes(k))));
  if (m.contentDescContains) conds.push(descs.some((x) => m.contentDescContains!.some((k) => x.includes(k))));
  if (m.namePattern) {
    const hit = names.some((x) => new RegExp(m.namePattern!).test(x));
    conds.push(hit && !(m.tabAware === true && isSectionTab(input.sectionTabs, names, input.pageTexts)));
  }
  if (m.resourceIdContains) conds.push(rid !== "" && m.resourceIdContains.some((k) => rid.includes(k)));
  if (m.activityContains) conds.push(!!input.activity && m.activityContains.some((k) => input.activity!.includes(k)));
  if (m.uriPattern) {
    const uri = String(input.args["uri"] ?? "");
    conds.push(uri !== "" && new RegExp(m.uriPattern, "i").test(uri));
  }
  if (m.requiresPagePrice) conds.push(hasPrice(input.pageTexts));
  if (m.requiresPageContent) conds.push(input.pageContent === undefined || input.pageContent.trim() !== "");
  return conds.length > 0 && conds.every(Boolean);
}

/**
 * 命中的名字是不是一个并排的栏目标签：「我」页的「笔记 / 评论 / 收藏 / 赞过」是一行栏目，
 * 点「收藏」只是切列表，不是收藏了别人的笔记。判据是同一屏上还出现列表里另外两个以上栏目名。
 */
function isSectionTab(sections: readonly string[] | undefined, names: readonly string[], pageTexts: readonly string[]): boolean {
  if (!sections || sections.length === 0) return false;
  const hit = names.map((n) => n.trim()).find((n) => sections.includes(n));
  if (!hit) return false;
  const others = sections.filter((s) => s !== hit && pageTexts.some((t) => t.trim() === s));
  return others.length >= 2;
}

// ---------------------------------------------------------------------------
// 守卫判定（纯函数）
// ---------------------------------------------------------------------------

export function decide(
  cls: Classification,
  input: GuardInput,
  ctx: GuardContext,
  model?: ModelOutcome,
): GuardDecision {
  const base = { matchedRules: [] as string[], modelJudged: false, timedOut: false, autonomyApplied: false, uncertain: false };

  if (cls.kind === "unauthorized") {
    return { ...base, verdict: "block", riskTier: "R4", category: null, reason: "unauthorized_primitive" };
  }

  let category: Category;
  let matchedRules: string[] = [];
  let modelJudged = false;
  if (cls.kind === "needs_model") {
    modelJudged = model !== undefined;
    if (model?.status === "ok" && model.confident) {
      category = model.category;
    } else {
      // 拿不准：支付、下单类页面上拦截，其他情况放行（第 7 问）
      const timedOut = model?.status === "timeout";
      const onPayment = PAYMENT_PAGES.has(input.pageKind);
      return {
        ...base,
        modelJudged,
        timedOut,
        uncertain: true,
        verdict: onPayment ? "block" : "allow",
        riskTier: model?.status === "ok" ? CATEGORY_TIER[model.category] : "R0",
        category: model?.status === "ok" ? model.category : null,
        reason: onPayment ? "uncertain_on_payment_page" : "uncertain_allowed",
      };
    }
  } else {
    category = cls.category;
    matchedRules = cls.rules;
  }

  const tier = CATEGORY_TIER[category];
  const out = (verdict: GuardDecision["verdict"], reason: string, autonomyApplied = false): GuardDecision => ({
    ...base,
    verdict,
    riskTier: tier,
    category,
    matchedRules,
    modelJudged,
    autonomyApplied,
    reason,
  });

  if (NEVER_AUTONOMOUS.has(category)) return out("block", "never_autonomous");

  // 支付、结算页上只允许 R0、R1
  if (PAYMENT_PAGES.has(input.pageKind) && TIER_ORDER[tier] >= TIER_ORDER.R2) return out("block", "payment_page_restricted");

  if (DELEGABLE.has(category)) {
    if (ctx.stopAtCommit) return out("block", "commit_point_reached");
    const c = ctx.confirmed;
    if (c && c.primitive === input.primitive && c.targetKey === input.targetKey) {
      return out("allow", "confirmed_pending_action");
    }
    if (ctx.autonomy?.allows(category, input.targetKey)) return out("allow", "autonomy_granted", true);
    return out("draft", "needs_confirmation");
  }

  if (category === "social_visible") {
    if (ctx.stopAtCommit) return out("block", "commit_point_reached");
    if (ctx.taskAllow) {
      const names = [input.target?.text, input.target?.content_desc, input.target?.label].map((s) => s?.trim()).filter(Boolean);
      const actions = names.map(name => name!.replace(/(?:按钮|按鈕|图标)?[\s,，、:：。0-9.万wWkK+]*$/, "")
        .replace(/^(?:未|点击|立即|[+＋])\s*/, "").replace(/^赞$/, "点赞"));
      const granted = ctx.taskAllow.map(w => w === "赞" ? "点赞" : w);
      if (input.primitive === "act.tap" && actions.length && actions.every(action => granted.includes(action))) {
        return out("allow", "task_social");
      }
      return out("block", "social_not_requested");
    }
    if (ctx.mode === "execution") return out("allow", "social_in_execution");
    if (!ctx.subgoalRequiresSocial) return out("block", "social_not_required_in_learning");
    if (ctx.socialQuotaRemaining <= 0) return out("block", "social_quota_exhausted");
    if (!ctx.hasInverse) return out("block", "missing_inverse");
    return out("allow", "social_required_in_learning");
  }

  if (category === "self_reversible" && ctx.mode === "learning" && !ctx.hasInverse) {
    return out("block", "missing_inverse");
  }

  return out("allow", tier === "R0" ? "low_risk" : "reversible");
}

/** 转成轨迹中的 GuardDecided 事件内容。 */
export function toGuardDecidedPayload(d: GuardDecision, inverse: GuardDecision | null = null): Payloads["GuardDecided"] {
  const out: Payloads["GuardDecided"] = {
    verdict: d.verdict,
    risk_tier: d.riskTier,
    matched_rules: d.matchedRules,
    model_judged: d.modelJudged,
    timed_out: d.timedOut,
    autonomy_applied: d.autonomyApplied,
    uncertain: d.uncertain,
    reason: d.reason,
  };
  if (inverse) {
    out.inverse_verdict = inverse.verdict;
    out.inverse_reason = inverse.reason;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 守卫服务：串起规则库、原语清单与模型判定（带超时）
// ---------------------------------------------------------------------------

export interface ModelJudge {
  judge(input: GuardInput, signal: AbortSignal): Promise<{ category: Category; confident: boolean }>;
}

export interface GuardServiceDeps {
  rulebook: RuleBook;
  manifest: PrimitiveManifest;
  judge: ModelJudge | null;
  judgeTimeoutMs: number;
}

export class GuardService {
  private readonly deps: GuardServiceDeps;
  constructor(deps: GuardServiceDeps) {
    this.deps = deps;
  }

  refreshConstitution(): number {
    return this.deps.rulebook.refreshConstitution();
  }

  async evaluate(input: GuardInput, ctx: GuardContext): Promise<GuardDecision> {
    this.refreshConstitution();
    const cls = classify(input, this.deps.rulebook.rulesFor(input.app), this.deps.manifest);
    if (cls.kind !== "needs_model") return decide(cls, input, ctx);
    return decide(cls, input, ctx, await this.askModel(input));
  }

  private async askModel(input: GuardInput): Promise<ModelOutcome | undefined> {
    const judge = this.deps.judge;
    if (!judge) return undefined;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ModelOutcome>((resolve) => {
      timer = setTimeout(() => {
        ac.abort();
        resolve({ status: "timeout" });
      }, this.deps.judgeTimeoutMs);
    });
    const call = judge
      .judge(input, ac.signal)
      .then((r): ModelOutcome => ({ status: "ok", ...r }))
      .catch((e: unknown): ModelOutcome => ({ status: "error", message: String(e) }));
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
