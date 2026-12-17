import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FailureTag } from "../trajectory/events.ts";
import { analyzeSummaries } from "./analyzer.ts";
import type { RunSummary } from "./telemetry.ts";

const AT = "2026-12-17T02:00:00.000Z";

function summary(over: Partial<RunSummary> & { runId: string }): RunSummary {
  return {
    scopeKey: "account:aaaaaaaaaaaa",
    app: "com.xingin.xhs",
    mode: "execution",
    playbookId: null,
    outcome: "success",
    failureTag: null,
    modelCalls: 1,
    modelTimeouts: 0,
    actionCount: 2,
    actionFailures: 0,
    guardBlocks: 0,
    assistance: { security: 0, knowledge: 0, clarify: 0 },
    cost: 0.01,
    steps: 3,
    changedActions: 2,
    at: AT,
    ...over,
  };
}

describe("本地失败聚合与成功经验（Task 3）", () => {
  const runs: RunSummary[] = [
    // 3 个不同 app 的 perception 失败
    summary({ runId: "p1", app: "app.one", outcome: "fail", failureTag: "perception", at: "2026-12-16T01:00:00.000Z" }),
    summary({ runId: "p2", app: "app.two", outcome: "fail", failureTag: "perception", at: "2026-12-16T02:00:00.000Z" }),
    summary({ runId: "p3", app: "app.three", outcome: "fail", failureTag: "perception", at: "2026-12-16T03:00:00.000Z" }),
    // 2 个同 app 的 execution_fault 失败
    summary({ runId: "x1", app: "app.one", outcome: "fail", failureTag: "execution_fault", actionFailures: 1 }),
    summary({ runId: "x2", app: "app.one", outcome: "fail", failureTag: "execution_fault", guardBlocks: 1 }),
    // 2 个同 playbook 的成功复用
    summary({ runId: "s1", app: "app.one", playbookId: "pb-1", modelCalls: 1, actionCount: 2 }),
    summary({ runId: "s2", app: "app.one", playbookId: "pb-1", modelCalls: 3, actionCount: 4 }),
    // 1 个 aborted、1 个靠人工知识协助成功、1 个出过错后自愈成功
    summary({ runId: "a1", app: "app.two", outcome: "aborted" }),
    summary({ runId: "k1", app: "app.two", assistance: { security: 0, knowledge: 1, clarify: 0 } }),
    summary({ runId: "r1", app: "app.two", actionFailures: 1 }),
  ];

  test("失败簇按失败标签 + app 聚合；aborted 不计入失败簇；成功经验按 app + playbook 聚合且证据最多 20 个", () => {
    const r = analyzeSummaries(runs, AT);
    assert.equal(r.snapshot.runs, 10);
    assert.equal(r.snapshot.aborted, 1);
    assert.equal(r.snapshot.failure, 5);
    assert.equal(r.snapshot.success, 4);
    const perc = r.failureClusters.find((c) => c.key === "perception|app.one")!;
    assert.equal(perc.count, 1);
    assert.equal(perc.app, "app.one");
    assert.deepEqual(perc.runIds, ["p1"]);
    const exec = r.failureClusters.find((c) => c.key === "execution_fault|app.one")!;
    assert.equal(exec.count, 2);
    assert.deepEqual(exec.runIds, ["x1", "x2"]);
    assert.equal(r.failureClusters.reduce((n, c) => n + c.count, 0), 5, "aborted 不进入失败簇");
    assert.equal(r.snapshot.successExperiences[0]!.playbookId, "pb-1");
    assert.equal(r.snapshot.successExperiences[0]!.runs, 2);
    assert.equal(r.snapshot.successExperiences[0]!.successRate, 1);
    assert.equal(r.snapshot.successExperiences[0]!.modelCallsAvg, 2);
    assert.equal(r.snapshot.successExperiences[0]!.actionCountAvg, 3);
  });

  test("鲁棒性指标：动作失败率、模型超时率、守卫拦截率、出错后自愈率与示范消化", () => {
    const r = analyzeSummaries(runs, AT);
    // 动作总数 = 9×2 + s2 的 4 = 22；动作失败 2（x1、r1）；守卫拦截 1（x2）
    assert.equal(r.robustness.actionFailureRate, 2 / 22);
    assert.equal(r.robustness.guardBlockRate, 1 / 22);
    assert.equal(r.robustness.modelTimeoutRate, 0);
    // 出过错的运行：x1、x2、r1（3 个）；其中成功且不是靠知识协助的自愈：r1 → 1/3
    assert.equal(r.robustness.recoveredAfterFailureRate, 1 / 3);
    assert.equal(r.robustness.demonstrationDigested, 1, "靠知识协助完成的运行单独计数");
  });

  test("输入顺序变化不影响结果；重复 runId 不重复计数", () => {
    const a = analyzeSummaries(runs, AT);
    const b = analyzeSummaries([...runs].reverse(), AT);
    assert.deepEqual(a.snapshot, b.snapshot);
    assert.deepEqual(a.failureClusters, b.failureClusters);
    assert.deepEqual(a.robustness, b.robustness);
    const dup = analyzeSummaries([...runs, ...runs], AT);
    assert.equal(dup.snapshot.runs, 10);
    assert.equal(dup.failureClusters.find((c) => c.key === "execution_fault|app.one")!.count, 2);
  });
});
