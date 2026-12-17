import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AnyTrajectoryEvent } from "../../trajectory/events.ts";
import { buildResearchDigest } from "./digest.ts";

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}): AnyTrajectoryEvent {
  return {
    event_id: `e-${type}-${++seq}`,
    schema_version: 1,
    type,
    run_id: "r1",
    seq,
    ts: "2026-12-17T02:00:00.000Z",
    scope: { kind: "account", account_id: "a" },
    device_id: null,
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload,
    ...extra,
  } as unknown as AnyTrajectoryEvent;
}

function runEvents(steps = 2): AnyTrajectoryEvent[] {
  const events: AnyTrajectoryEvent[] = [];
  events.push(ev("RunStarted", { trigger: "user", task_template: null, task_text: "在小红书搜索“露营装备”", mode: "execution", playbook_id: null, pending_action_id: null }));
  events.push(ev("ObservationTaken", { package: "com.xingin.xhs", activity: "A.Home", fingerprint: "fp1", texts: [], page_kind: null }));
  events.push(ev("ObservationTaken", { package: "com.xingin.xhs", activity: "A.Search", fingerprint: "fp2", texts: [], page_kind: null }));
  for (let i = 0; i < steps; i++) {
    const label = i === 0 ? "搜索" : `步骤${i + 1}`;
    const tap = ev("ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target: { text: label }, via_skill: null, inverse: null });
    events.push(tap);
    if (i === 0) {
      events.push(ev("ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 10 }, { causation_id: tap.event_id }));
    } else if (i === 1) {
      events.push(ev("GuardDecided", { verdict: "block", risk_tier: "R2", matched_rules: ["host_floor"], model_judged: false, timed_out: false, autonomy_applied: false, reason: "commit_point" }, { causation_id: tap.event_id }));
    } else {
      events.push(ev("ActionExecuted", { ok: false, error: "控件不可点", screen_changed: false, duration_ms: 10 }, { causation_id: tap.event_id }));
    }
  }
  events.push(ev("AssistanceRequested", { runId: "r1", kind: "knowledge", what: "请出示搜索入口", why: "找不到", completionCondition: "回到搜索页", timeoutS: 60, notifyTargets: ["user"] }));
  events.push(ev("SubgoalAccepted", { subgoal_id: "task", rule_results: {}, claim: "没找到结果" }));
  events.push(ev("RunFinished", { outcome: "fail", self_reported: "fail", steps, cost: 0.01, prelim_failure_tag: "app_gap" }));
  return events;
}

describe("研究摘要：内容与预算", () => {
  test("包含任务、app 与页面、结果与失败标签、步骤结果与协助请求", () => {
    const d = buildResearchDigest(runEvents(2));
    assert.match(d.text, /任务：在小红书搜索“露营装备”/);
    assert.match(d.text, /App：com\.xingin\.xhs；页面：A\.Home → A\.Search/);
    assert.match(d.text, /结果：fail（自报 fail；失败标签 app_gap）；模式 execution；触发 user/);
    assert.match(d.text, /1\. tap「搜索」 ✓/);
    assert.match(d.text, /2\. tap「步骤2」（守卫：commit_point）/);
    assert.match(d.text, /请求协助：请出示搜索入口/);
    assert.match(d.text, /完成说明：没找到结果/);
    assert.equal(d.app, "com.xingin.xhs");
    assert.equal(d.outcome, "fail");
    assert.equal(d.failureTag, "app_gap");
    assert.equal(d.stepCount, 2);
    assert.equal(d.truncated, false);
    assert.ok(!d.text.includes("pngB64"));
  });

  test("步数上限：超出部分省略并标出截断", () => {
    const d = buildResearchDigest(runEvents(6), { maxSteps: 3 });
    assert.equal(d.stepCount, 6);
    assert.equal(d.truncated, true);
    assert.match(d.text, /……其余 3 步省略/);
    assert.match(d.text, /3\. tap「步骤3」 ✗（控件不可点）/);
    assert.ok(!d.text.includes("4. tap"));
  });

  test("字符预算：超长时逐步截断，最终不超过预算", () => {
    const d = buildResearchDigest(runEvents(12), { maxSteps: 12, maxChars: 240 });
    assert.equal(d.truncated, true);
    assert.ok(d.text.length <= 240, `len=${d.text.length}`);
    assert.match(d.text, /按预算截断/);
  });

  test("背景会附在末尾并截断到 800 字", () => {
    const d = buildResearchDigest(runEvents(1), { background: "现有技能：\n" + "甲".repeat(2000) });
    assert.match(d.text, /现有技能/);
    const bgPart = d.text.slice(d.text.indexOf("现有技能"));
    assert.ok(bgPart.length <= 801, `bg=${bgPart.length}`);
  });
});
