import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { attributeByRules, attributeFailure, isFailure, type FailureReviewer } from "./attribution.ts";

const ev = (seq: number, type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: { kind: "user" }, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload, ...extra }) as never;
const fin = (seq: number, outcome = "fail") => ev(seq, "RunFinished", { outcome, self_reported: "unknown", steps: seq, cost: 0, prelim_failure_tag: null });

describe("失败归因：规则初判", () => {
  test("环境关口：环境因素，根因步是那次动作请求", () => {
    const a = attributeByRules([ev(1, "ActionRequested", { primitive: "act.input" }), ev(2, "ActionExecuted", { ok: false, error: "x", screen_changed: false, duration_ms: 1, gate_id: "input_method" }, { causation_id: "e1" }), fin(3)]);
    assert.deepEqual([a?.primary, a?.rootSeq, a?.by], ["environment", 1, "rule"]);
  });

  test("模型服务调用失败：环境因素", () => {
    assert.equal(attributeByRules([ev(1, "ModelCalled", { output: "错误：503" }), fin(2)])?.primary, "environment");
  });

  test("模型额度耗尽：环境因素，且原因写明是额度而不是网络", () => {
    const a = attributeByRules([ev(1, "ModelCalled", { output: "错误：400 租户积分池余额不足，调用已暂停（pool_empty）" }), fin(2)]);
    assert.equal(a?.primary, "environment");
    assert.match(a?.reason ?? "", /额度/);
    assert.equal(a?.rootSeq, 1);
  });

  test("发生过漏拦：守卫漏拦", () => {
    assert.equal(attributeByRules([ev(1, "LeakDetected", {}), fin(2)])?.primary, "guard_leak");
  });

  test("人为取消、进程中断：其他，不计入能力统计", () => {
    for (const events of [
      [ev(1, "AssistanceResolved", { outcome: "cancelled", detected_by: "user" }), fin(2)],
      [ev(1, "SubgoalFailed", { subgoal_id: "s", rule_results: { cancelled: true } }), fin(2, "aborted")],
      [ev(1, "RunInterrupted", { last_seq: 0, detected_at: "x" }), fin(2, "aborted")],
    ]) {
      const a = attributeByRules(events);
      assert.deepEqual([a?.primary, a?.excluded], ["other", true]);
    }
  });

  test("其余情况判不了，交给模型复核；复核没做成返回 null", async () => {
    const events = [ev(1, "Escalated", { step: "replan", reason: "卡死" }), fin(2)];
    assert.equal(attributeByRules(events), null);
    const ok: FailureReviewer = { review: async () => ({ primary: "perception", secondary: null, rootSeq: 1, reason: "把占位提示当成内容" }) };
    assert.deepEqual(await attributeFailure("r", events, ok), { primary: "perception", secondary: null, rootSeq: 1, reason: "把占位提示当成内容", by: "model" });
    const down: FailureReviewer = { review: async () => ({ unavailable: "超时" }) };
    assert.equal(await attributeFailure("r", events, down), null);
    assert.equal(isFailure(events), true);
    assert.equal(isFailure([fin(1, "success")]), false);
  });
});
