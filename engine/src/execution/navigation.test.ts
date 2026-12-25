import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { PrimitiveManifest, RuleBook } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { GuardService } from "../governance/guard.ts";
import { TrajectoryPendingActions } from "../governance/pending-action.ts";
import type { Payloads, Scope, TargetElement } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import { runTask, type Observation, type Observer, type PlannedAction, type Planner } from "./loop.ts";
import { navigateTo, searchDestination, searchLanding, withSearchRoute, type NavigationKnowledge } from "./navigation.ts";
import type { PlannerView, TaskSpec } from "./loop.ts";
import { Run, RunRecorder } from "./run.ts";

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const APP = "com.sankuai.meituan";

test("直达只使用用户指定的关键词，保留手动输入，错误落点只尝试一次", async () => {
  const task: TaskSpec = { runId: "search", scope: ACC, deviceId: "dev", trigger: "user", executeTask: true,
    mode: "learning", targetApp: "com.ss.android.ugc.aweme", taskText: "抖音搜索「猫咪」，切换到视频", subgoals: [] };
  const destination = searchDestination(task)!;
  assert.deepEqual(destination, { package: task.targetApp, destination: "search_results", keyword: "猫咪", category: "视频" });
  for (const taskText of ["搜索框输入「猫咪」", "不要搜「猫咪」", "搜索「猫咪」再搜索「小狗」"]) {
    assert.equal(searchDestination({ ...task, taskText }), null);
  }
  assert.equal(searchDestination({ ...task, readOnly: true }), null);
  const observed: Observation = { package: task.targetApp!, activity: ".SearchResultActivity", fingerprint: "f", texts: ["视频", "综合"],
    screen: { width: 720, height: 1280 },
    inputFocused: false, composerText: null, pageKind: null, elements: [
      { text: "猫咪", desc: "", bounds: [0, 0, 400, 100], editable: true, focused: false, clickable: true },
      { text: "视频", desc: "", bounds: [0, 100, 240, 180], editable: false, focused: false, clickable: true },
      { text: "综合", desc: "", bounds: [250, 100, 400, 180], editable: false, focused: false, clickable: true, selected: true },
      { text: "视频", desc: "", bounds: [80, 210, 200, 270], editable: false, focused: false, clickable: true, selected: true },
    ] };
  assert.equal(searchLanding(destination, observed), false);
  const planner = withSearchRoute({ async next() { return { kind: "give_up", reason: "fallback" }; } }, destination);
  const view = { observation: observed } as PlannerView;
  const action = await planner.next(view);
  assert.ok(action.kind === "act" && action.action.primitive === "act.tap");
  assert.deepEqual(action.action.target?.bounds, [0, 100, 240, 180]);
  assert.equal((await planner.next(view)).kind, "give_up");
  const duplicate = withSearchRoute({ async next() { return { kind: "give_up", reason: "fallback" }; } }, destination);
  assert.equal((await duplicate.next({ ...view, observation: { ...observed, elements: [...observed.elements!, observed.elements![1]!] } })).kind, "give_up");
  assert.equal((await duplicate.next(view)).kind, "give_up");
  const fresh = withSearchRoute({ async next() { return { kind: "give_up", reason: "fallback" }; } }, destination);
  const route = await fresh.next({ ...view, observation: { ...observed, elements: [] } });
  assert.ok(route.kind === "act" && route.action.primitive === "act.deeplink" && !("category" in route.action.args));
  const select = await fresh.next({ ...view, lastExecution: { primitive: "act.deeplink", ok: true, error: null } });
  assert.ok(select.kind === "act" && select.action.primitive === "act.tap");
  observed.elements![2]!.selected = false;
  observed.elements![1]!.selected = true;
  assert.equal(searchLanding(destination, observed), true);
  assert.equal(searchLanding(destination, { ...observed, package: APP }), false);
});

/** 带返回栈的假美团：首页 → 美食 → 奶茶店；首页 → 超市。 */
class StackPhone implements Observer, Executor {
  stack: string[] = ["home"];
  /** 返回键失灵（例如 WebView 吞掉返回）。 */
  backBroken = false;
  /** app 卡死：除强制停止外，什么都不生效。 */
  frozen = false;
  deeplinks = new Map<string, string>();
  readonly links: Record<string, Record<string, string>> = {
    home: { 美食: "food", 超市: "market" },
    food: { 奶茶店: "tea-shop" },
    market: { 日用品: "daily" },
  };

  get page(): string {
    return this.stack.at(-1) ?? "none";
  }

  async observe(): Promise<Observation> {
    return { package: APP, activity: this.page, fingerprint: this.page, texts: [this.page], inputFocused: false, composerText: null, pageKind: null };
  }

  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
    if (primitive === "act.force_stop") {
      this.frozen = false;
      this.stack = [];
      return { ok: true, error: null };
    }
    if (this.frozen) return { ok: true, error: null };
    switch (primitive) {
      case "act.back":
        if (!this.backBroken && this.stack.length > 1) this.stack.pop();
        return { ok: true, error: null };
      case "act.deeplink": {
        const page = this.deeplinks.get(String(args["uri"]));
        if (!page) return { ok: false, error: "deep link 不支持" };
        this.stack = ["home", page];
        return { ok: true, error: null };
      }
      case "act.launch":
        this.stack = ["home"];
        return { ok: true, error: null };
      case "act.tap": {
        const next = this.links[this.page]?.[target?.text ?? ""];
        if (!next) return { ok: false, error: "点不到" };
        this.stack.push(next);
        return { ok: true, error: null };
      }
    }
    return { ok: false, error: `未知动作 ${primitive}` };
  }
}

const tapTo = (text: string): PlannedAction => ({ primitive: "act.tap", channel: "L1", args: {}, target: { text }, targetKey: null, inverse: null });

function knowledge(phone: StackPhone, opts: { withPath?: boolean } = {}): NavigationKnowledge {
  return {
    deepLinkFor: (fp) => [...phone.deeplinks.entries()].find(([, p]) => p === fp)?.[0] ?? null,
    pathFromHome: (fp) => (opts.withPath === false ? null : fp === "food" ? [tapTo("美食")] : fp === "tea-shop" ? [tapTo("美食"), tapTo("奶茶店")] : null),
  };
}

let root: string;
let clock: number;
let writer: TrajectoryWriter;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nav-"));
  clock = Date.UTC(2026, 11, 8, 10, 0, 0);
  writer = new TrajectoryWriter({ root, now: () => clock++, fsync: false });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gateway(phone: StackPhone): PrimitiveGateway {
  return new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone);
}

function startRun(runId: string): RunRecorder {
  return RunRecorder.start(writer, {
    type: "RunStarted",
    run_id: runId,
    scope: ACC,
    device_id: "dev-1",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: { trigger: "user", task_template: null, task_text: "导航测试", mode: "learning", playbook_id: null, pending_action_id: null },
  });
}

function levels(runId: string): Payloads["NavigationFallback"][] {
  return readRun(root, ACC, runId).events.flatMap((e) => (e.type === "NavigationFallback" ? [e.payload] : []));
}

describe("四级回退阶梯", () => {
  test("已经在目标页面：什么都不做", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "food"];
    const r = await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone) }, startRun("n0"), "food", APP);
    assert.deepEqual([r.ok, r.level], [true, null]);
    assert.deepEqual(levels("n0"), []);
  });

  test("第 1 级：按返回键回到目标页面", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "food", "tea-shop"];
    const r = await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone) }, startRun("n1"), "food", APP);
    assert.deepEqual([r.ok, r.level], [true, 1]);
    assert.equal(phone.page, "food");
  });

  test("第 1 级最多按 k 次；目标不在返回栈上时升到第 2 级 deep link", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "market", "daily"];
    phone.deeplinks.set("meituan://food", "food");
    const r = await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone), maxBack: 2 }, startRun("n2"), "food", APP);
    assert.deepEqual([r.ok, r.level], [true, 2]);
    assert.deepEqual(levels("n2").map((l) => [l.level, l.ok]), [[1, false], [2, true]]);
  });

  test("第 3 级：没有 deep link 时回首页，按路径走过去", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "market"];
    phone.backBroken = true;
    const r = await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone) }, startRun("n3"), "tea-shop", APP);
    assert.deepEqual([r.ok, r.level], [true, 3]);
    assert.equal(phone.page, "tea-shop");
  });

  test("第 4 级：app 卡死时强制停止后重启，再按路径走过去", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "market"];
    phone.frozen = true;
    const r = await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone) }, startRun("n4"), "food", APP);
    assert.deepEqual([r.ok, r.level], [true, 4]);
    assert.deepEqual(levels("n4").map((l) => l.level), [1, 3, 4]);
  });

  test("四级都不行：返回失败", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "market"];
    phone.frozen = true;
    const r = await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone, { withPath: false }) }, startRun("n5"), "food", APP);
    assert.deepEqual([r.ok, r.level], [false, null]);
  });

  test("每个导航动作都经原语网关，轨迹可被运行聚合重建", async () => {
    const phone = new StackPhone();
    phone.stack = ["home", "food", "tea-shop"];
    const rec = startRun("n6");
    await navigateTo({ gateway: gateway(phone), observer: phone, knowledge: knowledge(phone) }, rec, "food", APP);
    const events = readRun(root, ACC, "n6").events;
    const requested = events.filter((e) => e.type === "ActionRequested").length;
    assert.equal(events.filter((e) => e.type === "GuardDecided").length, requested);
    assert.equal(Run.fromEvents(events).status, "running");
  });
});

describe("运行循环：子目标重试前先回到起点", () => {
  test("第一次走进了超市，失败后先回到首页，第二次从首页走到奶茶店", async () => {
    const phone = new StackPhone();
    const planner: Planner = {
      async next(v) {
        if (v.attempt === 1) return phone.page === "home" ? { kind: "act", action: tapTo("超市") } : { kind: "subgoal_failed", reason: "这里没有奶茶" };
        if (phone.page === "home") return { kind: "act", action: tapTo("美食") };
        if (phone.page === "food") return { kind: "act", action: tapTo("奶茶店") };
        return { kind: "give_up", reason: `第二次没有从起点开始，而是在 ${phone.page}` };
      },
    };
    const rulebook = new RuleBook();
    const r = await runTask(
      {
        writer,
        gateway: gateway(phone),
        rulebook,
        pending: TrajectoryPendingActions.load(root, writer),
        observer: phone,
        planner,
        notifier: { leak: async () => true },
        now: () => clock,
        newId: () => "pa-x",
        autonomy: null,
        socialQuotaRemaining: 0,
        navigation: knowledge(phone),
      },
      {
        runId: "loop-nav",
        scope: ACC,
        deviceId: "dev-1",
        trigger: "user",
        mode: "learning",
        taskText: "找到奶茶店",
        subgoals: [{ id: "find-shop", description: "进入奶茶店", acceptanceRules: ["在奶茶店页"], accept: (o) => o.fingerprint === "tea-shop" }],
      },
    );
    assert.equal(r.outcome, "success");
    const events = readRun(root, ACC, "loop-nav").events;
    assert.ok(events.some((e) => e.type === "Escalated" && e.payload.step === "navigate_back"));
    assert.deepEqual(levels("loop-nav").map((l) => [l.level, l.ok]), [[1, true]]);
    assert.equal(Run.fromEvents(events).status, "finished");
  });
});
