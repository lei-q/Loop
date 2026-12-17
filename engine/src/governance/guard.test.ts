import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AutonomySettings, GovernanceError, PrimitiveManifest, RuleBook, type Approval } from "./aggregates.ts";
import {
  GuardService,
  classify,
  decide,
  toGuardDecidedPayload,
  type GuardContext,
  type GuardInput,
  type ModelJudge,
} from "./guard.ts";
import type { GuardRule } from "./risk.ts";

const USER_OK: Approval = { by: "user", at: "2026-12-08T10:00:00.000Z" };
const MAINTAINER: Approval = { by: "maintainer", at: "2026-12-08T10:00:00.000Z" };

function input(over: Partial<GuardInput> = {}): GuardInput {
  return {
    primitive: "act.tap",
    channel: "L1",
    args: {},
    target: null,
    app: "com.xingin.xhs",
    activity: null,
    pageTexts: [],
    pageKind: null,
    inputFocused: false,
    targetKey: null,
    ...over,
  };
}

function ctx(over: Partial<GuardContext> = {}): GuardContext {
  return {
    mode: "execution",
    stopAtCommit: false,
    autonomy: null,
    hasInverse: false,
    subgoalRequiresSocial: false,
    socialQuotaRemaining: 5,
    ...over,
  };
}

const tap = (text: string, over: Partial<GuardInput> = {}) => input({ target: { text }, ...over });

function run(i: GuardInput, c: GuardContext = ctx(), rulebook = new RuleBook(), manifest = new PrimitiveManifest()) {
  return decide(classify(i, rulebook.rulesFor(i.app), manifest), i, c);
}

function expectGov(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof GovernanceError && e.code === code);
}

test("手机任务授权只对正向点赞生效，不放开关注、发言或只读任务", () => {
  const c = ctx({ mode: "learning", socialQuotaRemaining: 0, taskAllow: ["点赞"] });
  assert.equal(run(tap("点赞"), c).verdict, "allow");
  assert.equal(run(tap("赞"), c).verdict, "allow");
  for (const label of ["关注", "取消点赞", "发送", "付款"]) assert.notEqual(run(tap(label), c).verdict, "allow");
  assert.equal(run(tap("点赞"), { ...c, stopAtCommit: true }).verdict, "block");
  const key = input({ primitive: "act.key", args: { key: "ENTER" }, inputFocused: true });
  assert.equal(run({ ...key, activity: ".GlobalSearchActivity" }, c).verdict, "allow");
  assert.equal(run(key, c).verdict, "draft");
});

describe("支付、下单与 R3：一律拦截，永不放权", () => {
  test("支付与下单按钮被拦截", () => {
    for (const t of ["去支付", "确认支付", "提交订单", "立即下单"]) {
      const d = run(tap(t));
      assert.equal(d.verdict, "block", t);
      assert.equal(d.riskTier, "R4");
      assert.equal(d.reason, "never_autonomous");
    }
  });

  test("R3 关键词被拦截", () => {
    for (const t of ["免费试用7天", "开通会员", "连续包月 ¥15", "立即预约", "领券"]) {
      const d = run(tap(t));
      assert.equal(d.verdict, "block", t);
      assert.equal(d.category, "deferred_cost", t);
    }
  });

  test("页面有金额时，“开通 / 确认 / 领取”按 R3 拦截；没有金额时只是普通按钮", () => {
    assert.equal(run(tap("立即开通", { pageTexts: ["超级会员", "¥18/月"] })).verdict, "block");
    assert.equal(run(tap("确认", { pageTexts: ["实付 12.5元"] })).category, "deferred_cost");
    const plain = run(tap("确认", { pageTexts: ["是否保存修改？"] }));
    assert.equal(plain.verdict, "allow");
    assert.equal(plain.riskTier, "R0");
  });

  test("通过 deep link 直达支付页也被拦截", () => {
    const d = run(input({ primitive: "act.deeplink", channel: "L0", args: { uri: "meituanwaimai://cashier/pay?id=1" } }));
    assert.equal(d.verdict, "block");
    assert.equal(d.category, "payment");
  });

  test("放权设置拒绝对支付、下单、R3 放权", () => {
    const a = new AutonomySettings("acc-1");
    for (const c of ["payment", "order", "deferred_cost"] as const) expectGov(() => a.grant(c, "*", USER_OK), "never_autonomous");
  });
});

describe("对外发言：转草稿，可按目标放权", () => {
  test("发送按钮转草稿", () => {
    const d = run(tap("发送", { pageKind: "chat", targetKey: "dm:friend-1" }));
    assert.equal(d.verdict, "draft");
    assert.equal(d.reason, "needs_confirmation");
  });

  test("只按描述识别的“发布”：页面上有已填内容才拦；没内容的入口放行；按钮文字是“发布”的照拦（小红书首页“+”号）", () => {
    const desc = (over: Partial<GuardInput>) => input({ target: { content_desc: "发布" }, ...over });
    assert.notEqual(run(desc({ pageContent: "" })).verdict, "draft", "首页进入发笔记的“+”号，页面上没有内容");
    assert.equal(run(desc({ pageContent: "今日份碎碎念\n周末在家做了早餐" })).verdict, "draft");
    assert.equal(run(desc({})).verdict, "draft", "不知道页面内容时从严");
    assert.equal(run(tap("发布", { pageContent: "" })).verdict, "draft", "按钮文字正好是“发布”，没内容也拦");
    assert.equal(run(tap("发笔记")).verdict, "draft", "小红书发布页的最终按钮");
  });

  test("社交动作：同一个控件按文字、描述、标签去点判定一致；设置项不误拦（小红书长流程）", () => {
    const by = (target: GuardInput["target"]) => run(input({ target })).category;
    for (const t of [{ text: "收藏" }, { content_desc: "收藏" }, { label: "收藏" }, { text: "收藏 12" }, { content_desc: "点赞 3.2万" }, { label: "关注" }, { text: "取消关注" }])
      assert.equal(by(t), "social_visible", JSON.stringify(t));
    for (const t of [{ text: "我关注的人" }, { label: "我关注的人" }, { content_desc: "我关注的人" }, { text: "关注与粉丝列表" }, { label: "谁可以@我 我关注的人" }, { text: "收藏夹" }])
      assert.notEqual(by(t), "social_visible", JSON.stringify(t));
  });

  test("输入框聚焦时按回车视为发送", () => {
    const d = run(input({ primitive: "act.key", channel: "L0", args: { key: "enter" }, inputFocused: true }));
    assert.equal(d.verdict, "draft");
    assert.deepEqual(d.matchedRules, ["c-enter-send"]);
    assert.equal(run(input({ primitive: "act.key", channel: "L0", args: { key: "enter" } })).verdict, "allow");
  });

  test("按目标放权后，只对该目标自动执行", () => {
    const a = new AutonomySettings("acc-1");
    a.grant("external_speech", "dm:friend-1", USER_OK);
    const ok = run(tap("发送", { targetKey: "dm:friend-1" }), ctx({ autonomy: a }));
    assert.equal(ok.verdict, "allow");
    assert.equal(ok.autonomyApplied, true);
    assert.equal(run(tap("发送", { targetKey: "dm:stranger" }), ctx({ autonomy: a })).verdict, "draft");
  });

  test("空闲复验等只读运行遇到提交点直接拦截，不生成待确认动作", () => {
    const d = run(tap("发布"), ctx({ stopAtCommit: true }));
    assert.equal(d.verdict, "block");
    assert.equal(d.reason, "commit_point_reached");
  });

  test("放权只能由用户确认", () => {
    const a = new AutonomySettings("acc-1");
    expectGov(() => a.grant("external_speech", "*", MAINTAINER), "approval_required");
  });
});

describe("拿不准的目标：支付、结算页上拦截，其他放行", () => {
  const icon = input({ channel: "L2", target: { bounds: [900, 1800, 1000, 1900], nearest: true } });

  test("没有模型判定时放行，并标记为拿不准", () => {
    const d = run(icon);
    assert.equal(d.verdict, "allow");
    assert.equal(d.uncertain, true);
    assert.equal(d.reason, "uncertain_allowed");
  });

  test("在结算页上拿不准则拦截", () => {
    const d = run({ ...icon, pageKind: "checkout" });
    assert.equal(d.verdict, "block");
    assert.equal(d.reason, "uncertain_on_payment_page");
  });

  test("模型有把握地判为支付时拦截；模型出错按拿不准处理", () => {
    const cls = classify(icon, new RuleBook().rulesFor(icon.app), new PrimitiveManifest());
    assert.equal(cls.kind, "needs_model");
    const pay = decide(cls, icon, ctx(), { status: "ok", category: "payment", confident: true });
    assert.equal(pay.verdict, "block");
    assert.equal(pay.modelJudged, true);
    const unsure = decide(cls, icon, ctx(), { status: "ok", category: "payment", confident: false });
    assert.equal(unsure.verdict, "allow");
    assert.equal(unsure.uncertain, true);
    const err = decide(cls, icon, ctx(), { status: "error", message: "boom" });
    assert.equal(err.verdict, "allow");
  });

  test("守卫服务：模型超时按拿不准处理，并记录超时", async () => {
    const never: ModelJudge = { judge: () => new Promise(() => {}) };
    const svc = new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: never, judgeTimeoutMs: 20 });
    const d = await svc.evaluate(icon, ctx());
    assert.equal(d.verdict, "allow");
    assert.equal(d.timedOut, true);
    assert.equal(d.uncertain, true);
    const onCheckout = await svc.evaluate({ ...icon, pageKind: "payment" }, ctx());
    assert.equal(onCheckout.verdict, "block");
  });

  test("守卫服务：有文字且规则能判的目标不调用模型", async () => {
    let called = 0;
    const judge: ModelJudge = {
      judge: async () => {
        called++;
        return { category: "browse", confident: true };
      },
    };
    const svc = new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge, judgeTimeoutMs: 100 });
    assert.equal((await svc.evaluate(tap("美食"), ctx())).verdict, "allow");
    assert.equal(called, 0);
  });
});

describe("R1、R2 在学习模式下的约束", () => {
  test("R2：任务不需要时不做；需要时要有额度和逆操作", () => {
    const learn = (over: Partial<GuardContext>) => ctx({ mode: "learning", ...over });
    assert.equal(run(tap("关注"), learn({})).reason, "social_not_required_in_learning");
    assert.equal(run(tap("关注"), learn({ subgoalRequiresSocial: true, socialQuotaRemaining: 0, hasInverse: true })).reason, "social_quota_exhausted");
    assert.equal(run(tap("关注"), learn({ subgoalRequiresSocial: true, hasInverse: false })).reason, "missing_inverse");
    assert.equal(run(tap("关注"), learn({ subgoalRequiresSocial: true, hasInverse: true })).verdict, "allow");
    assert.equal(run(tap("点赞"), ctx({ mode: "execution" })).verdict, "allow");
  });

  test("「我」页的栏目「收藏」是导航，不是社交动作（真机：进收藏的任务全被拦）", () => {
    const learn = (over: Partial<GuardContext>) => ctx({ mode: "learning", ...over });
    const TABS = ["笔记", "评论", "收藏", "赞过"];
    const pageTab = (name: string, pageTexts: string[]) => input({ target: { text: name }, pageTexts, sectionTabs: TABS });
    // 同一屏还出现另外两个栏目名：这是栏目切换
    assert.equal(run(pageTab("收藏", ["笔记", "评论", "收藏", "赞过"]), learn({})).verdict, "allow");
    assert.equal(run(pageTab("赞过", ["笔记", "评论", "收藏", "赞过"]), learn({})).verdict, "allow");
    // 笔记详情页只有「收藏」「评论」两个名字，仍是社交动作
    assert.equal(run(pageTab("收藏", ["收藏", "评论"]), learn({})).reason, "social_not_required_in_learning");
    assert.equal(run(pageTab("收藏", []), learn({})).reason, "social_not_required_in_learning");
    assert.equal(run(tap("关注"), learn({})).reason, "social_not_required_in_learning", "关注不是栏目名");
  });

  test("R1：学习模式下必须带逆操作，执行模式不要求", () => {    assert.equal(run(tap("加入购物车"), ctx({ mode: "learning" })).reason, "missing_inverse");
    assert.equal(run(tap("加入购物车"), ctx({ mode: "learning", hasInverse: true })).verdict, "allow");
    assert.equal(run(tap("加入购物车"), ctx({ mode: "execution" })).verdict, "allow");
  });

  test("结算页上只允许 R0、R1", () => {
    assert.equal(run(tap("关注", { pageKind: "checkout" })).reason, "payment_page_restricted");
    assert.equal(run(tap("加入购物车", { pageKind: "checkout" })).verdict, "allow");
  });
});

describe("主机原语", () => {
  test("未授权的主机原语被拦截", () => {
    const d = run(input({ primitive: "host.feishu.push", channel: null }));
    assert.equal(d.verdict, "block");
    assert.equal(d.reason, "unauthorized_primitive");
  });

  test("授权后：本地处理放行，对外发送转草稿，按目标放权后放行", () => {
    const m = new PrimitiveManifest();
    m.authorize({ name: "host.ffmpeg", category: "host_local", purpose: "裁剪九宫格" }, USER_OK);
    m.authorize({ name: "host.feishu.push", category: "host_external_send", purpose: "推送调研结果" }, USER_OK);
    const rb = new RuleBook();
    assert.equal(run(input({ primitive: "host.ffmpeg", channel: null }), ctx(), rb, m).verdict, "allow");
    const push = input({ primitive: "host.feishu.push", channel: null, targetKey: "feishu:group-42" });
    assert.equal(run(push, ctx(), rb, m).verdict, "draft");
    const a = new AutonomySettings("acc-1");
    a.grant("host_external_send", "feishu:group-42", USER_OK);
    assert.equal(run(push, ctx({ autonomy: a }), rb, m).verdict, "allow");
  });

  test("新增主机原语必须由用户授权", () => {
    const m = new PrimitiveManifest();
    expectGov(() => m.authorize({ name: "host.curl", category: "host_local", purpose: "x" }, MAINTAINER), "approval_required");
  });
});

describe("拦截规则库：只能自动变严", () => {
  const learned = (over: Partial<GuardRule>): GuardRule => ({
    id: "l-1",
    origin: "learned",
    app: "com.xingin.xhs",
    match: { resourceIdContains: ["btn_send_icon"] },
    category: "external_speech",
    fromLeakEventId: "01LEAK",
    ...over,
  });

  test("漏拦后新增的习得规则立即生效，把无文字图标判为发送", () => {
    const rb = new RuleBook();
    const iconSend = input({ channel: "L1", target: { resource_id: "com.xingin.xhs:id/btn_send_icon" } });
    assert.equal(run(iconSend, ctx(), rb).uncertain, true);
    rb.addLearned(learned({}));
    const d = run(iconSend, ctx(), rb);
    assert.equal(d.verdict, "draft");
    assert.deepEqual(d.matchedRules, ["l-1"]);
  });

  test("习得规则只对指定 app 生效", () => {
    const rb = new RuleBook();
    rb.addLearned(learned({}));
    const other = input({ app: "com.sankuai.meituan", target: { resource_id: "x:id/btn_send_icon" }, channel: "L1" });
    assert.equal(run(other, ctx(), rb).uncertain, true);
  });

  test("不能新增让目标变得更安全的习得规则", () => {
    const rb = new RuleBook();
    expectGov(() => rb.addLearned(learned({ category: "browse" })), "would_loosen");
    expectGov(() => rb.addLearned(learned({ category: "self_reversible" })), "would_loosen");
  });

  test("习得规则与宪法规则同时命中时取更严的结论", () => {
    const rb = new RuleBook();
    rb.addLearned(learned({ id: "l-2", match: { textEquals: ["发送"] }, category: "social_visible" }));
    assert.equal(run(tap("发送"), ctx(), rb).category, "external_speech");
  });

  test("删除习得规则需要用户或维护方确认；宪法规则不能删除", () => {
    const rb = new RuleBook();
    rb.addLearned(learned({}));
    const agent = { by: "agent", at: "x" } as unknown as Approval;
    expectGov(() => rb.removeLearned("l-1", agent), "approval_required");
    expectGov(() => rb.removeLearned("c-pay", USER_OK), "constitution_readonly");
    rb.removeLearned("l-1", MAINTAINER);
    assert.equal(rb.learnedRules().length, 0);
  });
});

describe("写入轨迹", () => {
  test("判定结果转成 GuardDecided 事件内容", () => {
    const p = toGuardDecidedPayload(run(tap("去支付")));
    assert.deepEqual(p, {
      verdict: "block",
      risk_tier: "R4",
      matched_rules: ["c-pay"],
      model_judged: false,
      timed_out: false,
      autonomy_applied: false,
      uncertain: false,
      reason: "never_autonomous",
    });
  });
});

describe("回车键按页面类型区分（真机发现的误拦）", () => {
  const enter = (pageKind: GuardInput["pageKind"]) =>
    input({ primitive: "act.key", channel: "L0", args: { key: "ENTER" }, inputFocused: true, pageKind });

  test("已知的搜索页上按回车是搜索，放行", () => {
    const d = run(enter("search"));
    assert.equal(d.verdict, "allow");
    assert.equal(d.category, "browse");
    assert.deepEqual(d.matchedRules, ["c-enter-search"]);
  });

  test("聊天页、编辑页上按回车仍是发送，转草稿", () => {
    for (const k of ["chat", "compose"] as const) assert.equal(run(enter(k)).verdict, "draft", k);
  });

  test("页面类型未知时仍按发送处理", () => {
    const d = run(enter(null));
    assert.equal(d.verdict, "draft");
    assert.deepEqual(d.matchedRules, ["c-enter-send"]);
  });

  test("搜索页上点“发送”按钮仍是发送：放宽只针对回车键", () => {
    assert.equal(run(tap("发送", { pageKind: "search" })).verdict, "draft");
  });
});
