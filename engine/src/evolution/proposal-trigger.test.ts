import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { FailureTag } from "../trajectory/events.ts";
import { analyzeSummaries } from "./analyzer.ts";
import { proposalsFromAnalysis } from "./proposal-trigger.ts";
import { ProposalQueue } from "./proposals.ts";
import type { RunSummary } from "./telemetry.ts";

const AT = "2026-12-17T02:00:00.000Z";

function summary(over: Partial<RunSummary> & { runId: string }): RunSummary {
  return {
    scopeKey: "account:aaaaaaaaaaaa",
    app: "com.xingin.xhs",
    mode: "execution",
    playbookId: null,
    outcome: "fail",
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

function fails(tag: FailureTag, apps: string[]): RunSummary[] {
  return apps.map((app, i) => summary({ runId: `${tag}-${app}-${i}`, app, failureTag: tag }));
}

describe("周期分析 → 提案触发（Task 4）", () => {
  test("同一失败标签在 3 个 app 上达到 3 次：生成带证据的提案；perception/judge_error 只建议 training_data", () => {
    const analysis = analyzeSummaries([...fails("perception", ["a.one", "a.two", "a.three"]), ...fails("execution_fault", ["b.one", "b.two", "b.three"])], AT);
    const drafts = proposalsFromAnalysis({ analysis, createdAt: AT, expiresAt: "2026-12-31T00:00:00.000Z" });
    const byTag = new Map(drafts.map((d) => [d.evidence.summary, d]));
    const perc = byTag.get("失败标签「perception」在 3 个 app 上出现 3 次")!;
    assert.equal(perc.kind, "training_data");
    assert.equal(perc.evidence.runIds.length, 3);
    assert.match(perc.trigger, /perception/);
    const exec = byTag.get("失败标签「execution_fault」在 3 个 app 上出现 3 次")!;
    assert.equal(exec.kind, "relax_rule");
    assert.ok(drafts.every((d) => !/任务原文|账号|@|1[3-9]\d{9}/.test(d.evidence.summary)));
  });

  test("样本不足（app 不够或次数不够）、只有 aborted、环境失败都不生成提案", () => {
    const fewApps = analyzeSummaries(fails("perception", ["a.one", "a.one", "a.one", "a.two"]), AT);
    assert.equal(proposalsFromAnalysis({ analysis: fewApps, createdAt: AT, expiresAt: "2026-12-31T00:00:00.000Z" }).length, 0);

    const fewRuns = analyzeSummaries([summary({ runId: "r1", app: "a.one", failureTag: "perception" }), summary({ runId: "r2", app: "a.two", failureTag: "perception" })], AT);
    assert.equal(proposalsFromAnalysis({ analysis: fewRuns, createdAt: AT, expiresAt: "2026-12-31T00:00:00.000Z" }).length, 0);

    const abortedOnly = analyzeSummaries([summary({ runId: "a1", app: "a.one", outcome: "aborted" }), summary({ runId: "a2", app: "a.two", outcome: "aborted" }), summary({ runId: "a3", app: "a.three", outcome: "aborted" })], AT);
    assert.equal(proposalsFromAnalysis({ analysis: abortedOnly, createdAt: AT, expiresAt: "2026-12-31T00:00:00.000Z" }).length, 0);

    const env = analyzeSummaries(fails("environment", ["a.one", "a.two", "a.three"]), AT);
    assert.equal(proposalsFromAnalysis({ analysis: env, createdAt: AT, expiresAt: "2026-12-31T00:00:00.000Z" }).length, 0);
  });

  test("同一 key + trigger 重跑只返回同一个 proposal；状态只能由用户或维护方决定", () => {
    const analysis = analyzeSummaries(fails("perception", ["a.one", "a.two", "a.three"]), AT);
    const dir = mkdtempSync(join(tmpdir(), "proposal-trigger-"));
    const file = join(dir, "proposals.json");
    const q = ProposalQueue.open(file);
    const first = q.createMany(proposalsFromAnalysis({ analysis, createdAt: AT, expiresAt: "2026-12-31T00:00:00.000Z" }));
    assert.equal(first.length, 1);
    const second = q.createMany(proposalsFromAnalysis({ analysis, createdAt: "2026-12-18T02:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z" }));
    assert.equal(second[0]!.id, first[0]!.id);
    assert.equal(q.list().length, 1);
    assert.equal(q.list()[0]!.state, "pending");
    q.expireAndSave(file, "2027-02-01T00:00:00.000Z");
    assert.equal(ProposalQueue.open(file).list()[0]!.state, "expired");
  });
});
