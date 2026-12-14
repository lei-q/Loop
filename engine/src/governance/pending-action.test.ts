import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GovernanceError, PrimitiveManifest, RuleBook, type Approval } from "./aggregates.ts";
import { classify, decide, type GuardContext, type GuardInput } from "./guard.ts";
import { DEFAULT_TTL_MS, InMemoryPendingActions, PendingAction, hashIntent, type Intent } from "./pending-action.ts";

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
const USER: Approval = { by: "user", at: "2026-12-08T10:00:00.000Z" };
const MAINTAINER: Approval = { by: "maintainer", at: "2026-12-08T10:00:00.000Z" };
const SCOPE = { kind: "account", account_id: "acc-1" } as const;

const ctx: GuardContext = {
  mode: "execution",
  stopAtCommit: false,
  autonomy: null,
  hasInverse: false,
  subgoalRequiresSocial: false,
  socialQuotaRemaining: 5,
};

function gin(over: Partial<GuardInput> = {}): GuardInput {
  return {
    primitive: "act.tap",
    channel: "L1",
    args: {},
    target: { text: "发送" },
    app: "com.xingin.xhs",
    activity: null,
    pageTexts: [],
    pageKind: "chat",
    inputFocused: false,
    targetKey: "dm:friend-1",
    ...over,
  };
}

function manifestWithFeishu(): PrimitiveManifest {
  const m = new PrimitiveManifest();
  m.authorize({ name: "host.feishu.push", category: "host_external_send", purpose: "推送调研结果" }, USER);
  return m;
}

function judge(i: GuardInput, c: GuardContext = ctx, m = new PrimitiveManifest()) {
  return decide(classify(i, new RuleBook().rulesFor(i.app), m), i, c);
}

const DM: Intent = { content: "周末一起去露营吗？", target: "dm:friend-1", location: "com.xingin.xhs/聊天页" };

function deviceDraft(id = "pa-1", ttlMs?: number): PendingAction {
  const input = gin();
  return PendingAction.create({
    id,
    decision: judge(input),
    input,
    scope: SCOPE,
    runId: "run-1",
    causationEventId: "01REQ",
    intent: DM,
    hostReplay: null,
    now: T0,
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
}

function hostDraft(): PendingAction {
  const m = manifestWithFeishu();
  const input = gin({ primitive: "host.feishu.push", channel: null, target: null, pageKind: null, targetKey: "feishu:group-42" });
  const args = { group: "group-42", text: "帖子倾向分析：偏正面，影响面中等" };
  return PendingAction.create({
    id: "pa-host",
    decision: judge(input, ctx, m),
    input,
    scope: SCOPE,
    runId: "run-2",
    causationEventId: "01REQ2",
    intent: { content: args.text, target: "feishu:group-42", location: "host.feishu.push" },
    hostReplay: { primitive: "host.feishu.push", args },
    now: T0,
  });
}

function expectGov(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof GovernanceError && e.code === code);
}

describe("创建", () => {
  test("只能由“转草稿”的判定创建，默认 24 小时后过期", () => {
    const pa = deviceDraft();
    assert.equal(pa.status, "pending");
    assert.equal(pa.kind, "device");
    assert.equal(pa.category, "external_speech");
    assert.equal(pa.expiresAt - pa.createdAt, DEFAULT_TTL_MS);
    const created = pa.drainEvents();
    assert.equal(created[0]?.type, "PendingActionCreated");

    const pay = gin({ target: { text: "去支付" }, pageKind: null });
    expectGov(
      () => PendingAction.create({ id: "x", decision: judge(pay), input: pay, scope: SCOPE, runId: "r", causationEventId: "e", intent: DM, hostReplay: null, now: T0 }),
      "not_a_draft",
    );
  });

  test("主机原语必须保存重放参数；设备动作不能按原样重放", () => {
    const m = manifestWithFeishu();
    const hostIn = gin({ primitive: "host.feishu.push", channel: null, target: null, targetKey: "feishu:g" });
    const d = judge(hostIn, ctx, m);
    expectGov(
      () => PendingAction.create({ id: "h", decision: d, input: hostIn, scope: SCOPE, runId: "r", causationEventId: "e", intent: DM, hostReplay: null, now: T0 }),
      "missing_replay",
    );
    const devIn = gin();
    expectGov(
      () =>
        PendingAction.create({
          id: "d",
          decision: judge(devIn),
          input: devIn,
          scope: SCOPE,
          runId: "r",
          causationEventId: "e",
          intent: DM,
          hostReplay: { primitive: "act.tap", args: {} },
          now: T0,
        }),
      "unexpected_replay",
    );
  });
});

describe("确认、拒绝与过期", () => {
  test("只有用户能确认，并且必须确认展示给他的那份内容", () => {
    const pa = deviceDraft();
    expectGov(() => pa.confirm(MAINTAINER, pa.intentHash, T0 + 1000), "approval_required");
    const stale = hashIntent({ ...DM, content: "改过的内容" }, null);
    expectGov(() => pa.confirm(USER, stale, T0 + 1000), "intent_changed");
    const next = pa.confirm(USER, pa.intentHash, T0 + 1000);
    assert.deepEqual(next, { kind: "submission_task", pendingActionId: "pa-1" });
    assert.equal(pa.status, "confirmed");
  });

  test("主机原语确认后按原样重放", () => {
    const pa = hostDraft();
    const next = pa.confirm(USER, pa.intentHash, T0 + 1000);
    assert.equal(next.kind, "replay_host");
    if (next.kind === "replay_host") {
      assert.equal(next.primitive, "host.feishu.push");
      assert.deepEqual(next.args, { group: "group-42", text: "帖子倾向分析：偏正面，影响面中等" });
    }
    pa.markSubmitted();
    assert.equal(pa.status, "submitted");
    assert.deepEqual(pa.drainEvents().map((e) => e.type), ["PendingActionCreated", "PendingActionConfirmed", "PendingActionSubmitted"]);
  });

  test("过期后不能再确认", () => {
    const pa = deviceDraft("pa-2", 60_000);
    expectGov(() => pa.confirm(USER, pa.intentHash, T0 + 60_000), "bad_status");
    assert.equal(pa.status, "expired");
  });

  test("拒绝后不能再确认", () => {
    const pa = deviceDraft();
    pa.reject(USER, T0 + 10);
    assert.equal(pa.status, "rejected");
    expectGov(() => pa.confirm(USER, pa.intentHash, T0 + 20), "bad_status");
  });
});

describe("提交任务", () => {
  test("屏幕上的内容与确认的一致才能提交（忽略空白差异）", () => {
    const pa = deviceDraft();
    pa.confirm(USER, pa.intentHash, T0 + 1);
    assert.equal(pa.verifyBeforeSubmit("  周末一起去露营吗？\n"), true);
    pa.markSubmitted();
    assert.equal(pa.status, "submitted");
  });

  test("内容不一致时退回待确认，需要重新确认", () => {
    const pa = deviceDraft();
    pa.confirm(USER, pa.intentHash, T0 + 1);
    assert.equal(pa.verifyBeforeSubmit("周末一起去露营吗"), false);
    assert.equal(pa.status, "pending");
    assert.equal(pa.returnReason, "content_mismatch");
    expectGov(() => pa.markSubmitted(), "bad_status");
    pa.confirm(USER, pa.intentHash, T0 + 2);
    assert.equal(pa.status, "confirmed");
  });

  test("提交任务中断时退回待确认", () => {
    const pa = deviceDraft();
    pa.confirm(USER, pa.intentHash, T0 + 1);
    pa.returnToPending("interrupted");
    assert.equal(pa.status, "pending");
    const types = pa.drainEvents().map((e) => e.type);
    assert.equal(types.at(-1), "PendingActionReturned");
  });
});

describe("与守卫配合", () => {
  test("确认后只放行同一原语、同一目标的那一次动作", () => {
    const pa = deviceDraft();
    expectGov(() => pa.toConfirmedContext(), "bad_status");
    pa.confirm(USER, pa.intentHash, T0 + 1);
    const c = { ...ctx, confirmed: pa.toConfirmedContext() };
    const ok = judge(gin(), c);
    assert.equal(ok.verdict, "allow");
    assert.equal(ok.reason, "confirmed_pending_action");
    assert.equal(judge(gin({ targetKey: "dm:someone-else" }), c).verdict, "draft");
  });

  test("确认不能用来放行支付", () => {
    const pa = deviceDraft();
    pa.confirm(USER, pa.intentHash, T0 + 1);
    const c = { ...ctx, confirmed: pa.toConfirmedContext() };
    assert.equal(judge(gin({ target: { text: "去支付" } }), c).verdict, "block");
  });
});

describe("仓储", () => {
  test("列出未过期的待确认动作，并批量处理过期", () => {
    const repo = new InMemoryPendingActions();
    repo.save(deviceDraft("a", 60_000));
    repo.save(deviceDraft("b"));
    assert.equal(repo.listPending(T0 + 1).length, 2);
    const expired = repo.expireDue(T0 + 60_000);
    assert.deepEqual(expired.map((p) => p.id), ["a"]);
    assert.deepEqual(repo.listPending(T0 + 60_000).map((p) => p.id), ["b"]);
  });
});
