import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AnyTrajectoryEvent } from "../../trajectory/events.ts";
import { clusterContext, clusterFailedRuns } from "./clusters.ts";

let seq = 0;
function failed(runId: string, app: string, tag: string | null): AnyTrajectoryEvent[] {
  return [
    {
      event_id: `e1-${++seq}`,
      type: "RunStarted",
      run_id: runId,
      seq,
      ts: "2026-12-17T02:00:00.000Z",
      scope: { kind: "account", account_id: "a" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { trigger: "user", task_template: null, task_text: "任务原文", mode: "execution", playbook_id: null, pending_action_id: null },
    },
    {
      event_id: `e2-${++seq}`,
      type: "ObservationTaken",
      run_id: runId,
      seq,
      ts: "2026-12-17T02:00:00.000Z",
      scope: { kind: "account", account_id: "a" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { package: app, activity: "A", fingerprint: "fp", texts: [] },
    },
    {
      event_id: `e3-${++seq}`,
      type: "RunFinished",
      run_id: runId,
      seq,
      ts: "2026-12-17T02:00:00.000Z",
      scope: { kind: "account", account_id: "a" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { outcome: "fail", self_reported: "fail", steps: 3, cost: 0.01, prelim_failure_tag: tag },
    },
  ] as unknown as AnyTrajectoryEvent[];
}

describe("跨运行失败聚类（P4）", () => {
  test("按 app + 失败标签聚簇，按数量从多到少排序；重复 runId 只算一次", () => {
    const candidates = [
      { scope: { kind: "account", account_id: "a" }, runId: "r1", events: failed("r1", "com.xingin.xhs", "app_gap") },
      { scope: { kind: "account", account_id: "a" }, runId: "r2", events: failed("r2", "com.xingin.xhs", "app_gap") },
      { scope: { kind: "account", account_id: "a" }, runId: "r2", events: failed("r2", "com.xingin.xhs", "app_gap") },
      { scope: { kind: "account", account_id: "a" }, runId: "r3", events: failed("r3", "com.ss.android.ugc.aweme", "perception") },
    ] as const;
    const clusters = clusterFailedRuns(candidates);
    assert.equal(clusters.length, 2);
    assert.equal(clusters[0]!.key, "com.xingin.xhs|app_gap");
    assert.equal(clusters[0]!.count, 2);
    assert.deepEqual(clusters[0]!.runIds, ["r1", "r2"]);
    assert.equal(clusters[1]!.count, 1);
    assert.equal(clusterContext(clusters, "r1"), "同类失败：app com.xingin.xhs 上失败标签「app_gap」共有 2 次（本次是其中之一）。");
    assert.equal(clusterContext(clusters, "r3"), null, "孤例不提示");
    assert.equal(clusterContext(clusters, "r-missing"), null);
    // 不带任务原文
    assert.ok(!JSON.stringify(clusters).includes("任务原文"));
  });
});
