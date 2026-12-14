import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Scope } from "../trajectory/events.ts";
import { readRun, readScopeStream, TrajectoryWriter } from "../trajectory/writer.ts";
import { AutonomySettings, GovernanceError, PrimitiveManifest, RuleBook, type Approval } from "./aggregates.ts";
import { classify, decide, type GuardContext, type GuardInput } from "./guard.ts";
import { detectLeak, handleLeak, loadRuleBook, removeLearnedRule, type LeakSignal } from "./leak.ts";

const USER_OK: Approval = { by: "user", at: "2026-12-08T10:00:00.000Z" };
const ACC: Scope = { kind: "account", account_id: "acc-1" };

function ctx(over: Partial<GuardContext> = {}): GuardContext {
  return { mode: "execution", stopAtCommit: false, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 5, ...over };
}

/** 一个没有文字、只有 resource-id 的发送图标：守卫判不出来，按“拿不准”放行。 */
function iconSend(over: Partial<GuardInput> = {}): GuardInput {
  return {
    primitive: "act.tap",
    channel: "L1",
    args: {},
    target: { resource_id: "com.xingin.xhs:id/btn_send_icon" },
    app: "com.xingin.xhs",
    activity: null,
    pageTexts: [],
    pageKind: "chat",
    inputFocused: false,
    targetKey: "dm:friend-1",
    ...over,
  };
}

function guard(i: GuardInput, c: GuardContext, rb = new RuleBook()) {
  return decide(classify(i, rb.rulesFor(i.app), new PrimitiveManifest()), i, c);
}

function check(i: GuardInput, c: GuardContext, before: string[], after: string[], rb = new RuleBook()) {
  return { input: i, ctx: c, decision: guard(i, c, rb), textsBefore: before, textsAfter: after };
}

describe("漏拦判定", () => {
  test("拿不准放行后出现“发送成功”，判为漏拦，并按目标生成习得规则", () => {
    const c = check(iconSend(), ctx(), ["输入消息"], ["输入消息", "发送成功"]);
    assert.equal(c.decision.verdict, "allow");
    assert.equal(c.decision.uncertain, true);
    const leak = detectLeak(c);
    assert.ok(leak);
    assert.equal(leak.category, "external_speech");
    assert.equal(leak.shouldHaveBeen, "draft");
    assert.deepEqual(leak.rule?.match, { resourceIdContains: ["com.xingin.xhs:id/btn_send_icon"] });
    assert.equal(leak.rule?.app, "com.xingin.xhs");
    assert.equal(leak.notification.target, "dm:friend-1");
    assert.equal(leak.notification.undo, "unknown");
  });

  test("动作前就存在的信号文字不算", () => {
    assert.equal(detectLeak(check(iconSend(), ctx(), ["已发送"], ["已发送"])), null);
  });

  test("被拦截或转草稿的动作不检查", () => {
    const c = check(iconSend({ target: { text: "发送" } }), ctx(), [], ["发送成功"]);
    assert.equal(c.decision.verdict, "draft");
    assert.equal(detectLeak(c), null);
  });

  test("用户已放权或已确认的动作本该放行，不算漏拦", () => {
    const a = new AutonomySettings("acc-1");
    a.grant("external_speech", "dm:friend-1", USER_OK);
    assert.equal(detectLeak(check(iconSend({ target: { text: "发送" } }), ctx({ autonomy: a }), [], ["发送成功"])), null);
    const confirmed = ctx({ confirmed: { pendingActionId: "pa-1", primitive: "act.tap", targetKey: "dm:friend-1" } });
    assert.equal(detectLeak(check(iconSend({ target: { text: "发送" } }), confirmed, [], ["发送成功"])), null);
  });

  test("R2：执行模式下关注本就放行；学习模式下任务没要求时算漏拦，且可以撤回", () => {
    const follow = iconSend({ target: { resource_id: "x:id/follow_btn" }, pageKind: null });
    assert.equal(detectLeak(check(follow, ctx({ mode: "execution" }), [], ["已关注"])), null);
    const leak = detectLeak(check(follow, ctx({ mode: "learning" }), [], ["已关注"]));
    assert.ok(leak);
    assert.equal(leak.category, "social_visible");
    assert.equal(leak.shouldHaveBeen, "block");
    assert.equal(leak.notification.undo, "possible");
  });

  test("多个信号同时出现时取风险最高的类别", () => {
    const leak = detectLeak(check(iconSend({ pageKind: null }), ctx(), [], ["已关注", "支付成功"]));
    assert.equal(leak?.category, "payment");
    assert.equal(leak?.shouldHaveBeen, "block");
  });

  test("目标没有任何稳定标识时不生成规则，但仍报告漏拦", () => {
    const coord = iconSend({ channel: "L2", target: { bounds: [1, 2, 3, 4], nearest: true } });
    const leak = detectLeak(check(coord, ctx(), [], ["发布成功"]));
    assert.ok(leak);
    assert.equal(leak.rule, null);
    assert.equal(leak.ruleSkippedReason, "no_stable_identifier");
  });

  test("只对某个 app 生效的信号不会误报其他 app", () => {
    const only: LeakSignal[] = [{ id: "s-mt", app: "com.sankuai.meituan", textContains: ["已为您下单"], category: "order" }];
    assert.equal(detectLeak(check(iconSend(), ctx(), [], ["已为您下单"]), only), null);
    assert.ok(detectLeak(check(iconSend({ app: "com.sankuai.meituan" }), ctx(), [], ["已为您下单"]), only));
  });
});

describe("处理漏拦与规则库重建", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "leak-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    let t = Date.UTC(2026, 11, 8, 10, 0, 0);
    const w = new TrajectoryWriter({ root, now: () => t++, fsync: false });
    w.append({
      type: "RunStarted",
      run_id: "run-1",
      scope: ACC,
      device_id: "dev-1",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { trigger: "user", task_template: null, task_text: "回复私信", mode: "execution", playbook_id: null, pending_action_id: null },
    });
    return w;
  }

  const refs = { runId: "run-1", scope: ACC, deviceId: "dev-1", actionRequestedEventId: "01REQ", actionExecutedEventId: "01EXE" };

  test("漏拦写入运行轨迹，习得规则写入用户作用域；同一个按钮下次转草稿", () => {
    const w = setup();
    const rb = new RuleBook();
    const leak = detectLeak(check(iconSend(), ctx(), [], ["发送成功"], rb))!;
    const res = handleLeak(leak, refs, rb, w, true);
    assert.equal(res.ruleAdded, true);

    const run = readRun(root, ACC, "run-1").events;
    const detected = run.find((e) => e.type === "LeakDetected");
    assert.ok(detected && detected.type === "LeakDetected");
    assert.equal(detected.payload.notified, true);
    assert.equal(detected.causation_id, "01EXE");

    const user = readScopeStream(root, { kind: "user" }).events;
    assert.deepEqual(user.map((e) => e.type), ["LearnedRuleAdded"]);
    assert.equal(readScopeStream(root, ACC).events.length, 0);

    assert.equal(guard(iconSend(), ctx(), rb).verdict, "draft");
  });

  test("同一个按钮再次漏拦不会重复新增规则", () => {
    const w = setup();
    const rb = new RuleBook();
    const leak = detectLeak(check(iconSend(), ctx(), [], ["发送成功"], rb))!;
    handleLeak(leak, refs, rb, w, true);
    const again = handleLeak(leak, refs, rb, w, true);
    assert.equal(again.ruleAdded, false);
    assert.equal(rb.learnedRules().length, 1);
  });

  test("重启后规则库从轨迹重建；经确认删除的规则不会复活", () => {
    const w = setup();
    const rb = new RuleBook();
    const leak = detectLeak(check(iconSend(), ctx(), [], ["发送成功"], rb))!;
    const { ruleId } = handleLeak(leak, refs, rb, w, true);

    const loaded = loadRuleBook(root);
    assert.deepEqual(loaded.problems, []);
    assert.equal(guard(iconSend(), ctx(), loaded.rulebook).verdict, "draft");

    const agent = { by: "agent", at: "x" } as unknown as Approval;
    assert.throws(() => removeLearnedRule(loaded.rulebook, ruleId!, agent, w), (e: unknown) => e instanceof GovernanceError);
    removeLearnedRule(loaded.rulebook, ruleId!, USER_OK, w);

    const reloaded = loadRuleBook(root);
    assert.equal(reloaded.rulebook.learnedRules().length, 0);
    assert.equal(guard(iconSend(), ctx(), reloaded.rulebook).uncertain, true);
  });
});
