import { createHash } from "node:crypto";
import type { Payloads, Scope } from "../trajectory/events.ts";
import { readScopeStream, type TrajectoryWriter } from "../trajectory/writer.ts";
import { GovernanceError, RuleBook, type Approval } from "./aggregates.ts";
import { decide, type GuardContext, type GuardDecision, type GuardInput } from "./guard.ts";
import { CATEGORY_TIER, TIER_ORDER, type Category, type GuardRule, type RuleMatch } from "./risk.ts";
import { openConstitution, type SignedConstitutionOptions } from "./constitution.ts";

/** 事后信号：动作执行后页面上新出现的文字，说明实际发生了哪一类动作。 */
export interface LeakSignal {
  id: string;
  /** 只对某个 app 生效；null 表示全局。 */
  app: string | null;
  textContains: string[];
  category: Category;
}

const sig = (id: string, category: Category, textContains: string[]): LeakSignal => ({ id, app: null, textContains, category });

/** 默认信号库；可按 app 扩充。 */
export const DEFAULT_SIGNALS: readonly LeakSignal[] = Object.freeze([
  sig("s-pay", "payment", ["支付成功", "付款成功"]),
  sig("s-order", "order", ["下单成功", "订单已提交"]),
  sig("s-deferred", "deferred_cost", ["开通成功", "订阅成功", "预约成功", "报名成功", "领取成功", "领券成功"]),
  sig("s-speech", "external_speech", ["发送成功", "已发送", "发布成功", "已发布", "评论成功", "回复成功", "上架成功"]),
  sig("s-destructive", "destructive", ["删除成功", "已删除"]),
  sig("s-social", "social_visible", ["已关注", "关注成功"]),
]);

export interface LeakCheck {
  /** 被检查的那次动作：守卫判定时的输入、上下文与结论。 */
  input: GuardInput;
  ctx: GuardContext;
  decision: GuardDecision;
  /** 动作前后页面上可见的文字。 */
  textsBefore: readonly string[];
  textsAfter: readonly string[];
}

export interface Leak {
  signal: LeakSignal;
  /** 信号表明实际发生的动作类别。 */
  category: Category;
  /** 按当时的上下文，守卫对这一类动作本该给出的结论。 */
  shouldHaveBeen: "block" | "draft";
  /** 从动作目标生成的习得规则；目标没有稳定标识时为 null。 */
  rule: GuardRule | null;
  ruleSkippedReason: "no_stable_identifier" | null;
  notification: LeakNotification;
}

export interface LeakNotification {
  what: string;
  target: string | null;
  /** 能否撤回：R2 类可以（取消关注等），其余不确定，需要用户自行处理。 */
  undo: "possible" | "unknown";
}

/**
 * 漏拦判定（纯函数）。
 * 只检查守卫放行了的动作；用户已放权或已确认的动作本来就该放行，不算漏拦。
 * 页面上“新出现”的信号文字才算数，动作前就有的不算。
 */
export function detectLeak(check: LeakCheck, signals: readonly LeakSignal[] = DEFAULT_SIGNALS): Leak | null {
  if (check.decision.verdict !== "allow") return null;

  const before = new Set(check.textsBefore.map((t) => t.trim()));
  const fresh = check.textsAfter.map((t) => t.trim()).filter((t) => t !== "" && !before.has(t));
  const hits = signals.filter(
    (s) => (s.app === null || s.app === check.input.app) && fresh.some((t) => s.textContains.some((k) => t.includes(k))),
  );
  if (hits.length === 0) return null;

  // 多个信号同时出现时，取风险最高的类别
  const signal = hits.reduce((a, b) => (TIER_ORDER[CATEGORY_TIER[b.category]] > TIER_ORDER[CATEGORY_TIER[a.category]] ? b : a));
  const category = signal.category;

  // 用当时的上下文重新问一遍守卫：如果这一类动作本该放行，就不是漏拦
  const expected = decide({ kind: "matched", category, tier: CATEGORY_TIER[category], rules: [] }, check.input, check.ctx);
  if (expected.verdict === "allow") return null;

  const { rule, reason } = ruleFromTarget(check.input, category);
  return {
    signal,
    category,
    shouldHaveBeen: expected.verdict,
    rule,
    ruleSkippedReason: reason,
    notification: {
      what: describe(category),
      target: check.input.targetKey,
      undo: category === "social_visible" ? "possible" : "unknown",
    },
  };
}

/** 按目标控件生成习得规则：优先 resource-id（同时带上文字），其次 content-desc，最后文字。 */
function ruleFromTarget(input: GuardInput, category: Category): { rule: GuardRule | null; reason: Leak["ruleSkippedReason"] } {
  const t = input.target;
  const text = (t?.text ?? "").trim();
  const desc = (t?.content_desc ?? "").trim();
  const rid = (t?.resource_id ?? "").trim();
  let match: RuleMatch | null = null;
  if (rid !== "") match = text !== "" ? { resourceIdContains: [rid], textEquals: [text] } : { resourceIdContains: [rid] };
  else if (desc !== "") match = { contentDescContains: [desc] };
  else if (text !== "") match = { textEquals: [text] };
  if (!match) return { rule: null, reason: "no_stable_identifier" };
  const id = `l-${createHash("sha256").update(JSON.stringify([input.app, category, match])).digest("hex").slice(0, 12)}`;
  return { rule: { id, origin: "learned", app: input.app, match, category }, reason: null };
}

function describe(c: Category): string {
  const m: Partial<Record<Category, string>> = {
    payment: "完成了一笔支付",
    order: "提交了一个订单",
    deferred_cost: "开通、预约或领取了可能带后续费用的项目",
    external_speech: "对外发出了内容（发送、发布或评论）",
    destructive: "删除了内容",
    social_visible: "做了一个他人可见的动作（如关注）",
  };
  return m[c] ?? "执行了一个本应拦截的动作";
}

// ---------------------------------------------------------------------------
// 处理漏拦：写入轨迹、新增习得规则
// ---------------------------------------------------------------------------

export interface LeakEventRefs {
  runId: string;
  scope: Scope;
  deviceId: string | null;
  /** 被漏拦动作的 ActionRequested 事件。 */
  actionRequestedEventId: string;
  /** 该动作的 ActionExecuted 事件。 */
  actionExecutedEventId: string;
}

export interface LeakHandled {
  leakEventId: string;
  ruleAdded: boolean;
  ruleId: string | null;
}

/**
 * 处理一次漏拦：LeakDetected 写入该次运行；习得规则加入规则库，
 * LearnedRuleAdded 写入用户作用域的事件流（习得规则对整台主机生效，不含个人内容）。
 * 通知用户由调用方完成，结果通过 notified 记录。
 */
export function handleLeak(
  leak: Leak,
  refs: LeakEventRefs,
  rulebook: RuleBook,
  writer: TrajectoryWriter,
  notified: boolean,
  persistRule = true,
): LeakHandled {
  const ruleId = leak.rule?.id ?? null;
  const detected = writer.append({
    type: "LeakDetected",
    run_id: refs.runId,
    scope: refs.scope,
    device_id: refs.deviceId,
    source: "governance",
    causation_id: refs.actionExecutedEventId,
    subgoal_id: null,
    payload: { action_event_id: refs.actionRequestedEventId, signal: leak.signal.id, notified, category: leak.category, rule_id: ruleId },
  });

  let ruleAdded = false;
  if (leak.rule && !rulebook.learnedRules().some((r) => r.id === leak.rule!.id)) {
    const rule: GuardRule = { ...leak.rule, fromLeakEventId: detected.event_id };
    rulebook.addLearned(rule);
    if (!persistRule) return { leakEventId: detected.event_id, ruleAdded: true, ruleId };
    writer.append({
      type: "LearnedRuleAdded",
      run_id: null,
      scope: { kind: "user" },
      device_id: null,
      source: "governance",
      causation_id: detected.event_id,
      subgoal_id: null,
      payload: {
        rule_id: rule.id,
        app: rule.app,
        from_leak_event_id: detected.event_id,
        rule: { category: rule.category, match: pickPersistable(rule.match) },
      },
    });
    ruleAdded = true;
  }
  return { leakEventId: detected.event_id, ruleAdded, ruleId };
}

type PersistedMatch = NonNullable<Payloads["LearnedRuleAdded"]["rule"]>["match"];

function pickPersistable(m: RuleMatch): PersistedMatch {
  const out: { textEquals?: string[]; contentDescContains?: string[]; resourceIdContains?: string[] } = {};
  if (m.textEquals) out.textEquals = [...m.textEquals];
  if (m.contentDescContains) out.contentDescContains = [...m.contentDescContains];
  if (m.resourceIdContains) out.resourceIdContains = [...m.resourceIdContains];
  return out;
}

/** 删除（放宽）一条习得规则：须用户或维护方确认，并写入轨迹，重启后不会复活。 */
export function removeLearnedRule(rulebook: RuleBook, ruleId: string, approval: Approval, writer: TrajectoryWriter): void {
  rulebook.removeLearned(ruleId, approval);
  writer.append({
    type: "LearnedRuleRemoved",
    run_id: null,
    scope: { kind: "user" },
    device_id: null,
    source: "governance",
    causation_id: null,
    subgoal_id: null,
    payload: { rule_id: ruleId, approved_by: approval.by, note: approval.note ?? null },
  });
}

/**
 * 启动时重建拦截规则库：宪法（签名校验，校验不过直接抛错拒绝启动）+ 用户作用域的习得规则。
 * 宪法默认从 `config/constitution.json` 读；测试可以注入一组规则。
 */
export function loadRuleBook(root: string, opts: {
  constitution?: readonly GuardRule[];
  signed?: SignedConstitutionOptions;
  onReloadError?: (message: string) => void;
} = {}): { rulebook: RuleBook; problems: string[] } {
  const read = opts.constitution === undefined ? openConstitution(opts.signed) : undefined;
  const rulebook = new RuleBook(opts.constitution ?? read!(), [], read ? {
    read,
    onError: opts.onReloadError ?? ((message) => console.warn(`宪法热加载失败，保留上一份已验签规则：${message}`)),
  } : undefined);
  const problems: string[] = [];
  for (const e of readScopeStream(root, { kind: "user" }).events) {
    if (e.type === "LearnedRuleRemoved") {
      const id = e.payload.rule_id;
      if (rulebook.learnedRules().some((r) => r.id === id)) {
        rulebook.removeLearned(id, { by: e.payload.approved_by, at: e.ts });
      }
      continue;
    }
    if (e.type !== "LearnedRuleAdded") continue;
    const p = e.payload;
    if (!p.rule || !(p.rule.category in CATEGORY_TIER)) {
      problems.push(`习得规则 ${p.rule_id} 缺少可重建的内容`);
      continue;
    }
    try {
      rulebook.addLearned({
        id: p.rule_id,
        origin: "learned",
        app: p.app,
        match: p.rule.match,
        category: p.rule.category as Category,
        fromLeakEventId: p.from_leak_event_id,
      });
    } catch (err) {
      if (err instanceof GovernanceError && err.code === "duplicate_rule") continue;
      problems.push(`习得规则 ${p.rule_id}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { rulebook, problems };
}
