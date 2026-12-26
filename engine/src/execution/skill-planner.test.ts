import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SkillContent } from "../skills/content.ts";
import type { Observation, PlannedAction, Planner, PlannerView, Step } from "./loop.ts";
import { SkillPlanner, type SkillForRun } from "./skill-planner.ts";

const APP = "com.xingin.xhs";

function skill(over: Partial<SkillContent> = {}): SkillForRun {
  return {
    id: "fix.xhs.ab12cd34",
    version: "v-1",
    content: {
      name: "固化流程：进设置",
      description: "进入通用设置",
      app: APP,
      notes: "任务模板：进设置",
      steps: [
        { primitive: "act.tap", target: { content_desc: "我" } },
        { primitive: "act.input", args: { text: "露营" } },
      ],
      ...over,
    },
  };
}

function obs(over: Partial<Observation> = {}): Observation {
  return {
    package: APP,
    activity: `${APP}.Main`,
    fingerprint: "fp",
    texts: ["我", "设置"],
    inputFocused: false,
    composerText: null,
    pageKind: null,
    elements: [
      { text: "", desc: "我", clickable: true, editable: false, focused: false, bounds: [0, 0, 100, 100] },
      { text: "设置", desc: "", clickable: true, editable: false, focused: false, bounds: [0, 100, 100, 200] },
    ],
    ...over,
  };
}

function inner(calls: string[]): Planner {
  return {
    async next(view: PlannerView): Promise<Step> {
      calls.push(view.feedback ?? "");
      return { kind: "claim_done", evidence: "完成" };
    },
  };
}

function view(o: Observation, over: Partial<PlannerView> = {}): PlannerView {
  return {
    task: { runId: "r1", scope: { kind: "account", account_id: "a" }, deviceId: null, trigger: "user", mode: "execution", taskText: "进设置", subgoals: [] },
    subgoal: { id: "task", description: "进设置", acceptanceRules: ["完成"], accept: () => false },
    attempt: 1,
    mode: "execution",
    observation: o,
    lastDecision: null,
    pendingAction: null,
    feedback: null,
    lastExecution: null,
    recordModelCall: () => {},
    ...over,
  };
}

describe("技能规划器：声明式步骤接入执行路径", () => {
  test("复验过的技能在布局、语言或版本改变后交回规划器，未派发旧动作", async () => {
    const env = { appVersion: "1.2.3", locale: "zh-CN", layout: "portrait" as const, runId: "verified", verifiedAt: 1 };
    for (const [version, locale, width] of [
      ["1.2.3", "zh-CN", 720],
      ["1.2.3", "zh-CN", 1920],
      ["1.2.4", "zh-CN", 720],
      ["1.2.3", "en-US", 720],
    ] as const) {
      const calls: string[] = [];
      const planner = new SkillPlanner({ skill: { ...skill(), environments: [env] }, inner: inner(calls) });
      const input = view(obs({ screen: { width, height: 1280 } }));
      input.task.appEnvironment = { version, locale };
      const step = await planner.next(input);
      const match = version === env.appVersion && locale === env.locale && width === 720;
      assert.equal(step.kind, match ? "act" : "claim_done");
      if (!match) assert.match(calls[0]!, /未经验证/);
    }
  });

  test("绑定页面图的技能按 ID 重新定位，最后一页不符也留下可追溯的偏离事件", async () => {
    const flow = skill({ steps: [{ primitive: "act.tap", from: "home", to: "settings", target: { resource_id: "app:id/open" } }] });
    const p = new SkillPlanner({ skill: { ...flow, bundleId: "b1" }, inner: inner([]),
      pages: { lookup: () => ({ nodeId: "home", kind: null, name: "首页" }) } });
    const o = obs();
    o.elements![1]!.resourceId = "app:id/open";
    const step = await p.next(view(o));
    assert.ok(step.kind === "act");
    assert.deepEqual(step.action.target?.bounds, [0, 100, 100, 200]);
    assert.equal(step.action.replay?.bundle_id, "b1");
    let recorded = false;
    await p.next(view(o, { lastExecution: { primitive: "act.tap", ok: true, error: null },
      recordDeviation(ref, reason, landingMismatch) {
        assert.equal(landingMismatch, true);
        assert.deepEqual(ref, step.action.replay);
        assert.match(reason, /终点/);
        recorded = true;
      } }));
    assert.equal(recorded, true);
    assert.equal(p.deviationInfo?.step, 1);
  });
  test("按定位符唯一定位控件，动作带 via_skill 与 bounds；走完后交给内层", async () => {
    const calls: string[] = [];
    const p = new SkillPlanner({ skill: skill(), inner: inner(calls) });
    const first = await p.next(view(obs()));
    assert.equal(first.kind, "act");
    const a = (first as { action: PlannedAction }).action;
    assert.equal(a.primitive, "act.tap");
    assert.deepEqual(a.target?.bounds, [0, 0, 100, 100]);
    assert.deepEqual(a.via_skill, { skill_id: "fix.xhs.ab12cd34", version: "v-1" });

    const second = await p.next(view(obs(), { lastExecution: { primitive: "act.tap", ok: true, error: null } }));
    assert.equal(second.kind, "act");
    assert.equal((second as { action: PlannedAction }).action.primitive, "act.input");
    assert.equal((second as { action: PlannedAction }).action.args["text"], "露营");

    const third = await p.next(view(obs(), { lastExecution: { primitive: "act.input", ok: true, error: null } }));
    assert.equal(third.kind, "claim_done");
    assert.match(calls[0]!, /执行完全部 2 步/);
  });

  test("目标找不到或有多个：记走偏并交给内层，带反馈", async () => {
    const calls: string[] = [];
    const p = new SkillPlanner({ skill: skill(), inner: inner(calls) });
    const dup = obs({
      elements: [
        { text: "", desc: "我", clickable: true, editable: false, focused: false, bounds: [0, 0, 100, 100] },
        { text: "", desc: "我", clickable: true, editable: false, focused: false, bounds: [0, 200, 100, 300] },
      ],
    });
    const step = await p.next(view(dup));
    assert.equal(step.kind, "claim_done");
    assert.match(calls[0]!, /有多个「我」/);
    assert.equal(p.deviationInfo?.step, 1);

    const calls2: string[] = [];
    const p2 = new SkillPlanner({ skill: skill(), inner: inner(calls2) });
    await p2.next(view(obs({ elements: [] })));
    assert.match(calls2[0]!, /找不到「我」/);
  });

  test("上一步执行失败或被守卫拦下：交给内层", async () => {
    const calls: string[] = [];
    const p = new SkillPlanner({ skill: skill(), inner: inner(calls) });
    await p.next(view(obs()));
    const failed = await p.next(view(obs(), { lastExecution: { primitive: "act.tap", ok: false, error: "点空了" } }));
    assert.equal(failed.kind, "claim_done");
    assert.match(calls[0]!, /执行失败：点空了/);

    const calls2: string[] = [];
    const p2 = new SkillPlanner({ skill: skill(), inner: inner(calls2) });
    await p2.next(view(obs()));
    await p2.next(view(obs(), { lastDecision: { verdict: "block", riskTier: "R2", category: null, matchedRules: [], modelJudged: false, timedOut: false, autonomyApplied: false, uncertain: false, reason: "危险" } }));
    assert.match(calls2[0]!, /被守卫拦下/);
  });

  test("技能实际派发使用实时容器边界，面板消失时把当前画面交回模型", async () => {
    const sw = skill({ steps: [{ primitive: "act.swipe", args: { containerDirection: "up", layout: "portrait", region: "bottom",
      containerId: "app:id/comments", ratio: 0.6 } }] });
    const current = obs({ screen: { width: 720, height: 1280 }, elements: [{ scrollable: true, resourceId: "app:id/comments",
      bounds: [0,520,720,1200], text: "", desc: "", clickable: false, editable: false, focused: false }] });
    const step = await new SkillPlanner({ skill: sw, inner: inner([]) }).next(view(current));
    assert.ok(step.kind === "act" && step.action.primitive === "act.swipe");
    assert.deepEqual(step.action.args.container, [0,520,720,1200]);
    assert.ok(Number(step.action.args.y2) > 520 && Number(step.action.args.y1) < 1200);
    const calls: string[] = [];
    await new SkillPlanner({ skill: sw, inner: inner(calls) }).next(view({ ...current, elements: [] }));
    assert.match(calls[0]!, /滚动容器/);
  });

  test("滑动方向按当前屏幕换算成像素；前台不是技能 app 时交给内层", async () => {
    const sw = skill({ steps: [{ primitive: "act.swipe", args: { direction: "up" } }] });
    const p = new SkillPlanner({ skill: sw, inner: inner([]) });
    const step = await p.next(view(obs({ screen: { width: 1080, height: 1920 } })));
    const a = (step as { action: PlannedAction }).action;
    assert.equal(a.args["y1"], 1382);
    assert.equal(a.args["y2"], 288);

    const calls: string[] = [];
    const p2 = new SkillPlanner({ skill: skill(), inner: inner(calls) });
    await p2.next(view(obs({ package: "com.other.app" })));
    assert.match(calls[0]!, /不是技能适用的 app/);
  });
});

test("复用输入绑定本次任务，缺少参数时交回模型", async () => {
  const make = () => new SkillPlanner({
    skill: skill({ steps: [{ primitive: "act.input", args: { text: "{{参数2}}" } }] }),
    inner: inner([]),
  });
  const v = view(obs());
  v.task.taskText = "在“北京”搜索“早餐”";
  const s = await make().next(v);
  assert.equal(s.kind === "act" && s.action.args["text"], "早餐");
  v.task.taskText = "搜索“北京”";
  assert.equal((await make().next(v)).kind, "claim_done");
});
