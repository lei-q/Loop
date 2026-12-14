import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PageIndex, StartNavigator } from "./knowledge-adapters.ts";
import type { Observation, PlannedAction, Planner, PlannerView, Step, TaskSpec } from "./loop.ts";
import { PlaybookPlanner } from "./playbook-planner.ts";
import type { Playbook } from "../knowledge/playbook.ts";

/**
 * 起点导航：流程的起点页对不上时，先按页面图把页面带回去，再重放；
 * 走不过去就明确交给内层，不猜坐标、不无限按 home。
 */

const APP = "com.demo.app";

function playbook(): Playbook {
  return {
    id: "pb-nav",
    app: APP,
    template: "打开设置里的账号与安全",
    steps: [
      { from: "n-settings", action: { primitive: "act.tap", args: {}, target: { text: "账号与安全" } }, to: "n-account" },
    ],
    outcomes: [],
    invalid: false,
  };
}

function obs(fingerprint: string | null): Observation {
  return {
    package: APP,
    activity: `${APP}.Main`,
    fingerprint,
    texts: [],
    inputFocused: false,
    composerText: null,
    pageKind: null,
  };
}

function pages(map: Record<string, string>): PageIndex {
  return {
    lookup: (_app, fp) => (fp && map[fp] ? { nodeId: map[fp]!, kind: null, name: map[fp]! } : null),
  };
}

function navigator(routes: Record<string, PlannedAction[] | null>, home = "n-home"): StartNavigator {
  return {
    route: (_app, from, to) => routes[`${from}->${to}`] ?? null,
    homeNodeId: () => home,
  };
}

const TAP: PlannedAction = {
  primitive: "act.tap",
  channel: "L1",
  args: {},
  target: { text: "搜索" },
  targetKey: null,
  inverse: null,
};

function view(o: Observation, over: Partial<PlannerView> = {}): PlannerView {
  const task: TaskSpec = {
    runId: "r1",
    scope: { kind: "user" },
    deviceId: "d1",
    trigger: "user",
    mode: "execution",
    taskText: "打开设置里的账号与安全",
    subgoals: [],
  };
  return {
    task,
    subgoal: { id: "task", description: "t", acceptanceRules: [], accept: () => false },
    attempt: 1,
    mode: "execution",
    observation: o,
    lastDecision: null,
    pendingAction: null,
    feedback: null,
    lastExecution: null,
    ...over,
  } as PlannerView;
}

function inner(): Planner & { calls: PlannerView[] } {
  const calls: PlannerView[] = [];
  return {
    calls,
    async next(v) {
      calls.push(v);
      return { kind: "give_up", reason: "inner" } satisfies Step;
    },
  };
}

/** 页内步骤：from 与 to 是同一个页面节点（清空、输入、切换栏目）。 */
function inPagePlaybook(): Playbook {
  return {
    id: "pb-inpage",
    app: APP,
    template: "在小红书搜索“{参数}”",
    steps: [
      { from: "n-search", action: { primitive: "act.clear_input", args: {}, target: null }, to: "n-search" },
      { from: "n-search", action: { primitive: "act.input", args: { text: "{{参数}}" }, target: null }, to: "n-search" },
    ],
    outcomes: [],
    invalid: false,
  };
}

function searchObs(composer: string, over: Partial<Observation> = {}): Observation {
  return { ...obs("fp-search"), texts: ["搜索", "历史记录"], composerText: composer, inputFocused: true, ...over };
}

describe("页内步骤事后校验（P1-2）", () => {
  test("页内步骤执行后页面毫无变化：判走偏，不继续往下走", async () => {
    const i = inner();
    const p = new PlaybookPlanner({
      playbook: inPagePlaybook(),
      params: ["露营"],
      inner: i,
      pages: pages({ "fp-search": "n-search" }),
    });
    const first = await p.next(view(searchObs("旧内容")));
    assert.equal((first as { action: PlannedAction }).action.primitive, "act.clear_input");
    // 清空之后输入框还是原来的内容、别无变化：这一步没生效
    const second = await p.next(view(searchObs("旧内容"), { lastExecution: { primitive: "act.clear_input", ok: true, error: null } }));
    assert.equal(second.kind, "give_up");
    assert.match(String(i.calls.at(-1)?.feedback), /没有生效|没有变化/);
    assert.equal(p.deviation?.step, 1);
  });

  test("清空一个本来就空的输入框：不算走偏，继续下一步", async () => {
    const p = new PlaybookPlanner({
      playbook: inPagePlaybook(),
      params: ["露营"],
      inner: inner(),
      pages: pages({ "fp-search": "n-search" }),
    });
    const first = await p.next(view(searchObs("")));
    assert.equal((first as { action: PlannedAction }).action.primitive, "act.clear_input");
    // 空框清空什么都不会变，这是预期行为，不是走偏（真机：搜索框本来就是空的）
    const second = await p.next(view(searchObs(""), { lastExecution: { primitive: "act.clear_input", ok: true, error: null } }));
    assert.equal(second.kind, "act");
    assert.equal((second as { action: PlannedAction }).action.args["text"], "露营");
    assert.equal(p.deviation, null);
  });

  test("页内步骤确实改变了内容：继续下一步，不判走偏", async () => {
    const p = new PlaybookPlanner({
      playbook: inPagePlaybook(),
      params: ["露营"],
      inner: inner(),
      pages: pages({ "fp-search": "n-search" }),
    });
    await p.next(view(searchObs("旧内容")));
    const second = await p.next(view(searchObs(""), { lastExecution: { primitive: "act.clear_input", ok: true, error: null } }));
    assert.equal(second.kind, "act");
    assert.equal((second as { action: PlannedAction }).action.args["text"], "露营");
    assert.equal(p.deviation, null);
  });

  test("列表条目变化也算生效（切换栏目的常见形状）", async () => {
    const listObs = (first: string): Observation => ({
      ...obs("fp-search"),
      texts: ["搜索"],
      list: { items: [{ title: first, texts: [] }], headers: [], reliable: true, page: "n-search" },
    } as Observation);
    const pb: Playbook = {
      ...inPagePlaybook(),
      steps: [{ from: "n-search", action: { primitive: "act.tap", args: {}, target: { text: "收藏" } }, to: "n-search" }],
    };
    const p = new PlaybookPlanner({ playbook: pb, params: [], inner: inner(), pages: pages({ "fp-search": "n-search" }) });
    await p.next(view(listObs("笔记 A")));
    const second = await p.next(view(listObs("笔记 B"), { lastExecution: { primitive: "act.tap", ok: true, error: null } }));
    assert.equal(second.kind, "give_up", "走完最后一步后交给内层，不算走偏");
    assert.equal(p.deviation, null);
  });
});

describe("滑动步骤：方向换算成像素", () => {
  test("playbook 只记方向，执行时按当前屏幕换算", async () => {
    const pb: Playbook = {
      id: "pb-swipe",
      app: APP,
      template: "翻到下一页",
      steps: [{ from: "n-search", action: { primitive: "act.swipe", args: { direction: "up" }, target: null }, to: "n-search" }],
      outcomes: [],
      invalid: false,
    };
    const p = new PlaybookPlanner({ playbook: pb, params: [], inner: inner(), pages: pages({ "fp-search": "n-search" }) });
    const step = await p.next(view({ ...obs("fp-search"), screen: { width: 1080, height: 2400 } }));
    assert.equal(step.kind, "act");
    assert.deepEqual((step as { action: PlannedAction }).action.args, { x1: 540, y1: 1800, x2: 540, y2: 600 });
  });

  test("拿不到屏幕尺寸：判走偏，不瞎猜坐标", async () => {
    const pb: Playbook = {
      id: "pb-swipe2",
      app: APP,
      template: "翻到下一页",
      steps: [{ from: "n-search", action: { primitive: "act.swipe", args: { direction: "up" }, target: null }, to: "n-search" }],
      outcomes: [],
      invalid: false,
    };
    const i = inner();
    const p = new PlaybookPlanner({ playbook: pb, params: [], inner: i, pages: pages({ "fp-search": "n-search" }) });
    const step = await p.next(view(obs("fp-search")));
    assert.equal(step.kind, "give_up");
    assert.match(String(i.calls.at(-1)?.feedback), /屏幕尺寸/);
  });
});

describe("起点导航", () => {
  test("起点对不上、也不在首页：先按 home 回桌面", async () => {
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: inner(),
      pages: pages({ "fp-msg": "n-messages" }),
      navigator: navigator({}),
    });
    const step = await p.next(view(obs("fp-msg")));
    assert.equal(step.kind, "act");
    assert.equal((step as { action: PlannedAction }).action.primitive, "act.home");
    assert.equal(p.deviation, null, "还没走偏，只是先回家");
  });

  test("已经在首页：沿页面图先走第一步", async () => {
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: inner(),
      pages: pages({ "fp-home": "n-home" }),
      navigator: navigator({ "n-home->n-settings": [TAP] }),
    });
    const step = await p.next(view(obs("fp-home")));
    assert.equal(step.kind, "act");
    assert.deepEqual((step as { action: PlannedAction }).action, TAP);
    assert.equal(p.deviation, null);
  });

  test("不在这个 app 里（例如在桌面）：先启动它", async () => {
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: inner(),
      pages: pages({}),
      navigator: navigator({}),
    });
    const step = await p.next(view({ ...obs(null), package: "com.android.launcher" }));
    assert.equal(step.kind, "act");
    assert.equal((step as { action: PlannedAction }).action.primitive, "act.launch");
    assert.deepEqual((step as { action: PlannedAction }).action.args, { package: APP, clear_task: true });
    assert.equal(p.deviation, null);
  });

  test("导航到起点后开始重放流程步骤", async () => {
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: inner(),
      pages: pages({ "fp-settings": "n-settings" }),
      navigator: navigator({}),
    });
    const step = await p.next(view(obs("fp-settings")));
    assert.equal(step.kind, "act");
    assert.equal((step as { action: PlannedAction }).action.target?.text, "账号与安全");
    assert.equal(p.replayed, 1);
  });

  test("找不到从当前页到起点的路径：走偏，交给内层", async () => {
    const i = inner();
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: i,
      pages: pages({ "fp-other": "n-other", "fp-home": "n-home" }),
      navigator: navigator({}),
    });
    // 先回首页（第一次），之后首页也走不到起点
    const first = await p.next(view(obs("fp-other")));
    assert.equal((first as { action: PlannedAction }).action.primitive, "act.home");
    const second = await p.next(view(obs("fp-home")));
    assert.equal(second.kind, "give_up");
    assert.match(String(i.calls.at(-1)?.feedback), /找不到/);
  });

  test("导航动作失败：记为走偏，不无限重试", async () => {
    const i = inner();
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: i,
      pages: pages({ "fp-msg": "n-messages" }),
      navigator: navigator({}),
    });
    await p.next(view(obs("fp-msg")));
    const step = await p.next(
      view(obs("fp-msg"), { lastExecution: { primitive: "act.home", ok: false, error: "设备掉线" } }),
    );
    assert.equal(step.kind, "give_up");
    assert.match(String(i.calls.at(-1)?.feedback), /导航回起点页时失败/);
  });

  test("重放走完交给模型时，明确要求先判断是否已完成", async () => {
    const i = inner();
    const p = new PlaybookPlanner({
      playbook: playbook(),
      params: [],
      inner: i,
      pages: pages({ "fp-settings": "n-settings", "fp-account": "n-account" }),
      navigator: navigator({}),
    });
    // 第一步已经重放过，画面落在终点页：没有任何可重放的步骤了，交给内层
    await p.next(view(obs("fp-settings")));
    await p.next(view(obs("fp-account"), { lastExecution: { primitive: "act.tap", ok: true, error: null } }));
    const note = String(i.calls.at(-1)?.feedback);
    assert.match(note, /先判断任务是否已经完成/);
    assert.match(note, /直接 done/);
  });

  test("没有导航能力：保持旧行为，直接交给内层", async () => {
    const i = inner();
    const p = new PlaybookPlanner({ playbook: playbook(), params: [], inner: i, pages: pages({ "fp-msg": "n-messages" }) });
    const step = await p.next(view(obs("fp-msg")));
    assert.equal(step.kind, "give_up");
    assert.match(String(i.calls.at(-1)?.feedback), /走偏/);
  });
});
