import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TargetElement } from "../trajectory/events.ts";
import { PrimitiveManifest, RuleBook } from "./aggregates.ts";
import { PrimitiveGateway, Ticket, type Executor, type PageContext } from "./gateway.ts";
import { GuardService, type GuardContext, type GuardInput } from "./guard.ts";

class RecordingExecutor implements Executor {
  calls: { primitive: string; target: TargetElement | null }[] = [];
  async execute(primitive: string, _args: Record<string, unknown>, target: TargetElement | null) {
    this.calls.push({ primitive, target });
    return { ok: true, error: null };
  }
}

function gateway() {
  const exec = new RecordingExecutor();
  const gw = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), exec);
  return { gw, exec };
}

const learning: GuardContext = { mode: "learning", stopAtCommit: false, autonomy: null, hasInverse: true, subgoalRequiresSocial: false, socialQuotaRemaining: 5 };

function tapInput(text: string, over: Partial<GuardInput> = {}): GuardInput {
  return {
    primitive: "act.tap",
    channel: "L1",
    args: {},
    target: { text },
    app: "com.sankuai.meituan",
    activity: null,
    pageTexts: [],
    pageKind: null,
    inputFocused: false,
    targetKey: null,
    ...over,
  };
}

const page: PageContext = { app: "com.sankuai.meituan", activity: null, pageTexts: [], pageKind: null, inputFocused: false };

describe("凭票据执行", () => {
  test("放行才签发票据；票据只能用一次", async () => {
    const { gw, exec } = gateway();
    const auth = await gw.authorize(tapInput("加入购物车"), learning, { primitive: "act.tap", args: {}, target: { text: "移出购物车" } });
    assert.equal(auth.decision.verdict, "allow");
    assert.ok(auth.ticket);
    await gw.execute(auth.ticket);
    assert.equal(exec.calls.length, 1);
    await assert.rejects(() => gw.execute(auth.ticket!), /已经用过/);
  });

  test("被拦截或转草稿的动作拿不到票据；自己构造的票据无效", async () => {
    const { gw, exec } = gateway();
    const pay = await gw.authorize(tapInput("去支付"), learning, null);
    assert.equal(pay.ticket, null);
    const send = await gw.authorize(tapInput("发送"), learning, null);
    assert.equal(send.decision.verdict, "draft");
    assert.equal(send.ticket, null);
    await assert.rejects(() => gw.execute(Ticket.issue()), /不是由本网关签发/);
    assert.equal(exec.calls.length, 0);
  });

  test("另一个网关签发的票据不能在这里使用", async () => {
    const a = gateway();
    const b = gateway();
    const auth = await a.gw.authorize(tapInput("美食"), learning, null);
    await assert.rejects(() => b.gw.execute(auth.ticket!), /不是由本网关签发/);
  });
});

describe("请求时审查逆操作", () => {
  test("逆操作需要删除内容：动作本身可放行，也被拦截", async () => {
    const { gw } = gateway();
    const auth = await gw.authorize(tapInput("存草稿"), learning, { primitive: "act.tap", args: {}, target: { text: "删除草稿" } });
    assert.equal(auth.decision.verdict, "block");
    assert.equal(auth.decision.reason, "unsafe_inverse");
    assert.equal(auth.inverseDecision?.verdict, "draft");
    assert.equal(auth.ticket, null);
  });

  test("逆操作涉及付款：拦截", async () => {
    const { gw } = gateway();
    const auth = await gw.authorize(tapInput("加入购物车"), learning, { primitive: "act.tap", args: {}, target: { text: "确认支付" } });
    assert.equal(auth.decision.reason, "unsafe_inverse");
  });

  test("逆操作只是普通按钮：放行，并返回逆操作的审查结果", async () => {
    const { gw } = gateway();
    const auth = await gw.authorize(tapInput("加入购物车"), learning, { primitive: "act.tap", args: {}, target: { text: "移出购物车" } });
    assert.equal(auth.decision.verdict, "allow");
    assert.equal(auth.inverseDecision?.verdict, "allow");
  });
});

describe("补偿经网关执行", () => {
  test("按当前页面重新审查，放行才执行", async () => {
    const { gw, exec } = gateway();
    const ok = await gw.compensate({ primitive: "act.tap", args: {}, target: { text: "移出购物车" } }, page);
    assert.equal(ok.ok, true);
    assert.equal(exec.calls.length, 1);
  });

  test("补偿时页面已变成结算页、逆操作又拿不准：拒绝执行并说明原因", async () => {
    const { gw, exec } = gateway();
    const r = await gw.compensate({ primitive: "act.tap", args: {}, target: { bounds: [1, 2, 3, 4], nearest: true } }, { ...page, pageKind: "checkout" });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /uncertain_on_payment_page/);
    assert.equal(exec.calls.length, 0);
  });
});
