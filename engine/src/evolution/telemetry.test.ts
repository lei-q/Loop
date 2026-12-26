import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { buildSnapshot, dedupeSummaries, summarizeRun } from "./telemetry.ts";

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, ts = "2026-12-17T02:00:00.000Z"): AnyTrajectoryEvent {
  return {
    event_id: `e-${type}-${++seq}`,
    schema_version: 1,
    type,
    run_id: "r1",
    seq,
    ts,
    scope: { kind: "account", account_id: "acct-secret-1" },
    device_id: null,
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload,
  } as unknown as AnyTrajectoryEvent;
}

function successRun(runId: string, app = "com.xingin.xhs", playbookId: string | null = "pb-1"): AnyTrajectoryEvent[] {
  return [
    ev("RunStarted", { trigger: "user", task_template: null, task_text: "在小红书搜索“露营装备”", mode: "execution", playbook_id: playbookId, pending_action_id: null }),
    ev("ObservationTaken", { package: app, activity: "A", fingerprint: "fp", texts: ["露营装备"] }),
    ev("ActionRequested", { primitive: "act.tap", channel: "L1", args: { text: "露营装备" }, target: { text: "搜索" }, via_skill: null, inverse: null }),
    ev("ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 30 }),
    ev("ModelCalled", { role: "execution_decision", model: "m", input_refs: [], input_summary: "", output: "", tokens: { input: 1, output: 1 }, cost: 0.01, latency_ms: 10, timed_out: false }),
    ev("RunFinished", { outcome: "success", self_reported: "success", steps: 4, cost: 0.01, prelim_failure_tag: null }),
  ].map((e) => ({ ...e, run_id: runId }) as AnyTrajectoryEvent);
}

function failedRun(runId: string, app: string, tag: string): AnyTrajectoryEvent[] {
  return [
    ev("RunStarted", { trigger: "user", task_template: null, task_text: "任务原文", mode: "execution", playbook_id: null, pending_action_id: null }),
    ev("ObservationTaken", { package: app, activity: "A", fingerprint: "fp", texts: ["屏幕文字"] }),
    ev("ActionRequested", { primitive: "act.tap", channel: "L1", args: { text: "秘密输入" }, target: null, via_skill: null, inverse: null }),
    ev("ActionExecuted", { ok: false, error: "点空了", screen_changed: false, duration_ms: 30 }),
    ev("GuardDecided", { verdict: "block", risk_tier: "R2", matched_rules: ["x"], model_judged: false, timed_out: false, autonomy_applied: false, uncertain: false, reason: "拦截" }),
    ev("AssistanceRequested", { kind: "security", what: "验证码", why: "要人", completion_condition: "填完", timeout_s: 60, notify_targets: ["user"] }),
    ev("ModelCalled", { role: "execution_decision", model: "m", input_refs: [{ sha256: "deadbeef", kind: "png", bytes: 10 }], input_summary: "", output: "", tokens: { input: 1, output: 1 }, cost: 0.02, latency_ms: 10, timed_out: true }),
    ev("RunFinished", { outcome: "fail", self_reported: "fail", steps: 5, cost: 0.02, prelim_failure_tag: tag }),
  ].map((e) => ({ ...e, run_id: runId }) as AnyTrajectoryEvent);
}

describe("进化周期遥测摘要（Task 1）", () => {
  test("公共导航事故只归因于已派发的步骤，排除后续模型操作、系统弹窗与人工接管", () => {
    const replay = { kind: "skill", id: "cloud.flow.0123456789ab", version: "v1", total: 1, step: 1, bundle_id: "bnd-0123456789abcdef" };
    const tap = ev("ActionRequested", { primitive: "act.tap", replay });
    const receipt = (action: AnyTrajectoryEvent) => ({ ...ev("ActionExecuted", { ok: true }), causation_id: action.event_id });
    const check = (events: AnyTrajectoryEvent[]) => summarizeRun({ runId:"r1", events:[
      ev("RunStarted",{target_app:"com.example"}), ...events, ev("RunFinished",{outcome:"success",verification:"passed"}),
    ] })!.usage!.replays[0]!.incident;
    const other = ev("ObservationTaken", { package:"other.app" });
    assert.equal(check([tap,receipt(tap),other]),"cross_app");
    assert.equal(check([tap,receipt(tap),ev("ObservationTaken",{package:"com.android.systemui"})]),undefined);
    assert.equal(check([tap,receipt(tap),ev("TakeoverStarted",{}),other]),undefined);
    assert.equal(check([tap,receipt(tap),ev("LeakDetected",{action_event_id:tap.event_id})]),"unexpected_commit");
    assert.equal(check([tap,receipt(tap),ev("LeakDetected",{action_event_id:"other"})]),undefined);
    const one = ev("ActionRequested",{primitive:"act.input",replay});
    const two = ev("ActionRequested",{primitive:"act.input",replay});
    assert.equal(check([one,receipt(one),two,receipt(two)]),"duplicate_write");
  });
  test("同一技能推荐、实际回放、偏离后模型补做、人工接管分开统计，只计一次", () => {
    const ref = { kind: "skill", id: "xhs.search", version: "v1", total: 1, step: 1, bundle_id: "pack-1" };
    const action = ev("ActionRequested", { replay: ref });
    const events = [
      ev("RunStarted", { recommended_skills: [{ skill_id: ref.id, version: ref.version }] }),
      action,
      { ...ev("ActionExecuted", { ok: true }), causation_id: action.event_id },
      ev("RunFinished", { outcome: "success", verification: "passed" }),
    ];
    const result = () => summarizeRun({ runId: "r1", events })!.usage!;
    assert.equal(result().replays.length, 1);
    assert.equal(result().replays[0]!.independent, true);
    assert.equal(result().replays[0]!.bundleId, "pack-1");
    events.splice(3, 0, ev("Escalated", { replay: ref, reason: "页面偏离" }));
    assert.equal(result().replays[0]!.independent, false);
    assert.equal(result().replays[0]!.deviationAt, 1);
    events.splice(3, 1, ev("TakeoverStarted", {}));
    assert.equal(result().human, true);
    assert.equal(result().replays[0]!.independent, false);
    assert.equal(result().verification, "passed");
    assert.ok(!JSON.stringify(buildSnapshot([summarizeRun({ runId: "r1", events })!], "now")).includes(ref.id));
  });

  test("从轨迹提取聚合事实；任务原文、输入文字、控件文字、args、截图引用都不进入摘要", () => {
    const s = summarizeRun({ runId: "r1", events: successRun("r1") });
    assert.ok(s);
    assert.equal(s!.outcome, "success");
    assert.equal(s!.app, "com.xingin.xhs");
    assert.equal(s!.mode, "execution");
    assert.equal(s!.playbookId, "pb-1");
    assert.equal(s!.modelCalls, 1);
    assert.equal(s!.actionCount, 1);
    assert.equal(s!.steps, 1);
    assert.equal(s!.changedActions, 1);
    assert.equal(s!.cost, 0.01);
    const text = JSON.stringify(s);
    for (const forbidden of ["任务原文", "露营装备", "屏幕文字", "秘密输入", "deadbeef", "acct-secret-1", "搜索"]) {
      assert.ok(!text.includes(forbidden), `摘要不应包含 ${forbidden}`);
    }
    assert.match(s!.scopeKey, /^account:[0-9a-f]{12}$/);
  });

  test("单次纠偏决策的内部重试与独立验收分别计量，缺失用量有标志", () => {
    const events = successRun("r1");
    events.splice(-1,0,ev("ModelCalled",{role:"advisor",attempts:3,incomplete_usage:true,cost:0.01}),
      ev("ModelCalled",{role:"judging",cost:0.01}));
    const usage = summarizeRun({runId:"r1", events})!.usage!;
    assert.deepEqual([usage.decisionCalls,usage.reviewCalls,usage.retries,usage.missingCost],[2,1,2,true]);
  });

  test("失败运行：失败标签、超时、动作失败、守卫拦截、协助次数都被保留", () => {
    const s = summarizeRun({ runId: "r2", events: failedRun("r2", "com.xingin.xhs", "perception") });
    assert.ok(s);
    assert.equal(s!.outcome, "fail");
    assert.equal(s!.failureTag, "perception");
    assert.equal(s!.modelTimeouts, 1);
    assert.equal(s!.actionFailures, 1);
    assert.equal(s!.guardBlocks, 1);
    assert.equal(s!.assistance.security, 1);
  });

  test("缺 RunFinished 返回 null（pending）；重复 runId 只留一份；快照按摘要正确聚合", () => {
    const unfinished = successRun("r9").filter((e) => e.type !== "RunFinished");
    assert.equal(summarizeRun({ runId: "r9", events: unfinished }), null);

    const a = summarizeRun({ runId: "r1", events: successRun("r1") })!;
    const b = summarizeRun({ runId: "r1", events: successRun("r1") })!;
    const c = summarizeRun({ runId: "r2", events: failedRun("r2", "com.xingin.xhs", "perception") })!;
    const d = summarizeRun({ runId: "r3", events: failedRun("r3", "com.ss.android.ugc.aweme", "perception") })!;
    const e = summarizeRun({ runId: "r4", events: failedRun("r4", "com.xingin.xhs", "perception") })!;
    assert.equal(dedupeSummaries([a, b, c]).length, 2);

    const snap = buildSnapshot([a, b, c, d, e], "2026-12-17T03:00:00.000Z");
    assert.equal(snap.schema, 1);
    assert.equal(snap.runs, 4);
    assert.equal(snap.success, 1);
    assert.equal(snap.failure, 3);
    assert.equal(snap.byFailureTag["perception"], 3);
    assert.equal(snap.byApp["com.xingin.xhs"]!.runs, 3);
    assert.equal(snap.model.calls, 4);
    assert.equal(snap.model.timeouts, 3);
    assert.equal(snap.actions.failed, 3);
    assert.equal(snap.actions.guardBlocks, 3);
    assert.equal(snap.assistance.security, 3);
    assert.equal(snap.successExperiences.length, 1);
    assert.equal(snap.successExperiences[0]!.playbookId, "pb-1");
    assert.equal(snap.successExperiences[0]!.runs, 1);
    assert.deepEqual(snap.successExperiences[0]!.evidenceRunIds, ["r1"]);
    assert.ok(!JSON.stringify(snap).includes("acct-secret-1"));
  });
});
