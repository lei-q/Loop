import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { PrimitiveManifest, RuleBook } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { GuardService } from "../governance/guard.ts";
import { TrajectoryPendingActions } from "../governance/pending-action.ts";
import type { Scope, TargetElement } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import type { AssistanceOutcome, HumanChannel } from "./assistance.ts";
import { runTask, type LoopDeps, type Observation, type Observer, type PlannedAction, type Planner, type TaskSpec } from "./loop.ts";
import { Run } from "./run.ts";

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const APP = "com.sankuai.meituan";

class Phone implements Observer, Executor {
  page = "home";
  readonly links: Record<string, Record<string, string>> = { home: { 美食: "food" }, food: { 奶茶店: "tea-shop" } };
  async observe(): Promise<Observation> {
    return { package: APP, activity: this.page, fingerprint: this.page, texts: [this.page], inputFocused: false, composerText: null, pageKind: null };
  }
  async execute(primitive: string, _args: Record<string, unknown>, target: TargetElement | null) {
    if (this.page === "captcha") return { ok: false, error: "被验证码挡住" };
    if (primitive === "act.tap") {
      const next = this.links[this.page]?.[target?.text ?? ""];
      if (!next) return { ok: false, error: "点不到" };
      this.page = next;
      return { ok: true, error: null };
    }
    if (primitive === "act.back" || primitive === "act.launch") return { ok: true, error: null };
    return { ok: false, error: `未知动作 ${primitive}` };
  }
}

/** 假的人：被通知后按 behavior 行事；完成与否由运行循环提供的规则检测判断。 */
class FakeHuman implements HumanChannel {
  readonly notified: string[] = [];
  private readonly behavior: () => AssistanceOutcome | void;
  constructor(behavior: () => AssistanceOutcome | void) {
    this.behavior = behavior;
  }
  async notify(req: { what: string }) {
    this.notified.push(req.what);
    return ["desktop"];
  }
  async wait(check: () => Promise<boolean>) {
    const b = this.behavior();
    if (b === "cancelled") return { outcome: "cancelled" as const, detectedBy: "user" as const };
    if (b === "timeout") return { outcome: "timeout" as const, detectedBy: "rule" as const };
    for (let i = 0; i < 3; i++) if (await check()) return { outcome: "completed" as const, detectedBy: "rule" as const };
    return { outcome: "timeout" as const, detectedBy: "rule" as const };
  }
}

const tapTo = (text: string): PlannedAction => ({ primitive: "act.tap", channel: "L1", args: {}, target: { text }, targetKey: null, inverse: null });

/** 会处理验证码、会从首页走到美食页的规划。 */
const toFood: Planner = {
  async next(v) {
    if (v.observation.fingerprint === "captcha") {
      return {
        kind: "request_assistance",
        request: { kind: "security", what: "完成滑块验证码", why: "美团要求人机验证", completionCondition: "验证码页面消失", timeoutMs: 60_000, done: (o) => o.fingerprint !== "captcha" },
      };
    }
    if (v.observation.fingerprint === "home") return { kind: "act", action: tapTo("美食") };
    return { kind: "give_up", reason: "不认识的页面" };
  },
};

let root: string;
let clock: number;
let writer: TrajectoryWriter;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "assist-"));
  clock = Date.UTC(2026, 11, 8, 10, 0, 0);
  writer = new TrajectoryWriter({ root, now: () => clock++, fsync: false });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function deps(phone: Phone, planner: Planner, human?: HumanChannel): LoopDeps {
  return {
    writer,
    gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
    rulebook: new RuleBook(),
    pending: TrajectoryPendingActions.load(root, writer),
    observer: phone,
    planner,
    notifier: { leak: async () => true },
    now: () => clock,
    newId: () => "pa-x",
    autonomy: null,
    socialQuotaRemaining: 0,
    navigation: { deepLinkFor: () => null, pathFromHome: () => null },
    ...(human ? { human } : {}),
  };
}

function task(runId: string, target: string): TaskSpec {
  return {
    runId,
    scope: ACC,
    deviceId: "dev-1",
    trigger: "user",
    mode: "learning",
    taskText: `进入 ${target}`,
    subgoals: [{ id: "go", description: `进入 ${target}`, acceptanceRules: [`在 ${target} 页`], accept: (o) => o.fingerprint === target }],
  };
}

const types = (runId: string) => readRun(root, ACC, runId).events.map((e) => e.type);
function assertReplayable(runId: string): void {
  assert.equal(Run.fromEvents(readRun(root, ACC, runId).events).status, "finished");
}

test("用户跳过后，只能交付已有结果，不因页面变化自动同意或执行被拒动作", async () => {
  const phone = new Phone();
  let count = 0;
  const planner: Planner = {
    async next(v) {
      if (++count === 1) return { kind: "request_assistance", request: {
        kind: "clarify", what: "是否继续核对？", why: "还有两条未核实",
        completionCondition: "请决定", timeoutMs: 5000, done: () => true,
      }};
      assert.match(v.decision ?? "", /用户拒绝/);
      return {kind: "act", action: tapTo("美食")};
    },
  };
  const human: HumanChannel = {
    async notify() { return ["test"]; },
    async wait(check) {
      assert.equal(await check(), false);
      return { outcome: "skipped", detectedBy: "user" };
    },
  };
  const r = await runTask(deps(phone,planner,human), task("skip1","food"));
  assert.equal(count,2);
  assert.equal(r.outcome,"partial");
  assert.match(r.reason,/两条未核实/);
  assert.ok(!types("skip1").includes("ActionRequested"));
  assertReplayable("skip1");
});

describe("安全关口", () => {
  test("遇到验证码：请人处理，规则检测到完成后继续执行", async () => {
    const phone = new Phone();
    phone.page = "captcha";
    const human = new FakeHuman(() => {
      phone.page = "home";
    });
    const r = await runTask(deps(phone, toFood, human), task("a1", "food"));
    assert.equal(r.outcome, "success");
    assert.equal(r.assisted, 0, "安全关口不算示范消化");
    assert.deepEqual(human.notified, ["完成滑块验证码"]);
    const t = types("a1");
    const req = t.indexOf("AssistanceRequested");
    const res = t.indexOf("AssistanceResolved");
    assert.ok(req > 0 && res > req);
    assert.ok(t.slice(req, res).includes("ObservationTaken"), "等待期间的观察要记入轨迹");
    const resolved = readRun(root, ACC, "a1").events.find((e) => e.type === "AssistanceResolved");
    assert.ok(resolved && resolved.type === "AssistanceResolved");
    assert.deepEqual(resolved.payload, { outcome: "completed", detected_by: "rule" });
    assertReplayable("a1");
  });

  test("超时：回到起点并以 assistance_timeout 结束", async () => {
    const phone = new Phone();
    phone.page = "captcha";
    const r = await runTask(deps(phone, toFood, new FakeHuman(() => "timeout")), task("a2", "food"));
    assert.equal(r.outcome, "fail");
    assert.equal(r.reason, "assistance_timeout");
    assert.ok(readRun(root, ACC, "a2").events.some((e) => e.type === "Escalated" && e.payload.step === "navigate_back"));
    assertReplayable("a2");
  });

  test("用户取消：以 assistance_cancelled 结束", async () => {
    const phone = new Phone();
    phone.page = "captcha";
    const r = await runTask(deps(phone, toFood, new FakeHuman(() => "cancelled")), task("a3", "food"));
    assert.equal(r.reason, "assistance_cancelled");
    assertReplayable("a3");
  });

  test("没有人工通道：直接失败，不会卡住", async () => {
    const phone = new Phone();
    phone.page = "captcha";
    const r = await runTask(deps(phone, toFood), task("a4", "food"));
    assert.equal(r.reason, "assistance_unavailable");
    assertReplayable("a4");
  });
});

describe("知识求助", () => {
  test("重试用尽仍不会做：请人示范，示范完成即验收，计入示范消化", async () => {
    const phone = new Phone();
    const clueless: Planner = { next: async () => ({ kind: "subgoal_failed", reason: "不知道奶茶店在哪" }) };
    const human = new FakeHuman(() => {
      phone.page = "tea-shop";
    });
    const r = await runTask(deps(phone, clueless, human), task("k1", "tea-shop"));
    assert.equal(r.outcome, "success");
    assert.equal(r.assisted, 1);
    const events = readRun(root, ACC, "k1").events;
    assert.ok(events.some((e) => e.type === "Escalated" && e.payload.step === "assist"));
    const req = events.find((e) => e.type === "AssistanceRequested");
    assert.ok(req && req.type === "AssistanceRequested");
    assert.equal(req.payload.kind, "knowledge");
    assert.equal(req.subgoal_id, "go#assist");
    const acc = events.find((e) => e.type === "SubgoalAccepted");
    assert.ok(acc && acc.type === "SubgoalAccepted");
    assert.deepEqual(acc.payload.rule_results, { demonstrated: true });
    assert.ok(events.some((e) => e.type === "ObservationTaken" && e.payload.fingerprint === "tea-shop"), "示范过程留在轨迹里，日后可抽象为候选知识");
    assertReplayable("k1");
  });

  test("示范超时：子目标失败，运行结束", async () => {
    const phone = new Phone();
    const clueless: Planner = { next: async () => ({ kind: "subgoal_failed", reason: "不会" }) };
    const r = await runTask(deps(phone, clueless, new FakeHuman(() => "timeout")), task("k2", "tea-shop"));
    assert.equal(r.outcome, "fail");
    assert.equal(r.reason, "assistance_timeout");
    assert.equal(r.assisted, 0);
    assertReplayable("k2");
  });
});
