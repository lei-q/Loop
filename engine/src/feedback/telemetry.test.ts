import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { analyzeSummaries } from "../evolution/analyzer.ts";
import type { RunSummary } from "../evolution/telemetry.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { buildTelemetryPackage, FileOutboxReporter, type TelemetryPackage } from "./telemetry.ts";

const AT = "2026-12-17T02:00:00.000Z";
const root = () => mkdtempSync(join(tmpdir(), "loop-outbox-"));

function summary(over: Partial<RunSummary> & { runId: string }): RunSummary {
  return {
    scopeKey: "account:aaaaaaaaaaaa",
    app: "com.xingin.xhs",
    mode: "execution",
    playbookId: null,
    outcome: "fail",
    failureTag: "perception",
    modelCalls: 1,
    modelTimeouts: 0,
    actionCount: 1,
    actionFailures: 0,
    guardBlocks: 0,
    assistance: { security: 0, knowledge: 0, clarify: 0 },
    cost: 0.01,
    steps: 1,
    changedActions: 1,
    at: AT,
    ...over,
  };
}

function runEvents(runId: string, outcome: "success" | "fail"): AnyTrajectoryEvent[] {
  const ev = (type: string, payload: Record<string, unknown>) =>
    ({
      event_id: `${runId}-${type}`,
      schema_version: 1,
      type,
      run_id: runId,
      seq: 1,
      ts: AT,
      scope: { kind: "account", account_id: "acct-123" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload,
    }) as unknown as AnyTrajectoryEvent;
  return [
    ev("RunStarted", { trigger: "user", task_template: null, task_text: "联系 13812345678 @小明", mode: "execution", playbook_id: null, pending_action_id: null }),
    ev("ObservationTaken", { package: "com.xingin.xhs", activity: "A", fingerprint: "fp", texts: ["文字"], frame: { sha256: "deadbeef", kind: "png", bytes: 1 }, tree: { sha256: "feedface", kind: "xml", bytes: 1 } }),
    ev("ModelCalled", { role: "execution_decision", model: "m", input_refs: [{ sha256: "deadbeef", kind: "png", bytes: 1 }], input_summary: "", output: "", tokens: { input: 1, output: 1 }, cost: 0.01, latency_ms: 1, timed_out: false }),
    ev("RunFinished", { outcome, self_reported: outcome, steps: 1, cost: 0.01, prelim_failure_tag: outcome === "fail" ? "perception" : null }),
  ];
}

function analysisOf(runs: RunSummary[]) {
  return analyzeSummaries(runs, AT);
}

describe("脱敏上报包与文件 outbox（Task 6）", () => {
  test("失败样本优先、成功样本上限抽样；去标识并剥掉截图/控件树；包内无手机号、账号 handle、sha256", () => {
    const runs = [summary({ runId: "s1", outcome: "success", failureTag: null }), summary({ runId: "f1" }), summary({ runId: "f2" }), summary({ runId: "f3" })];
    const pkg = buildTelemetryPackage({
      analysis: analysisOf(runs),
      runs: [
        { runId: "s1", events: runEvents("s1", "success"), outcome: "success" },
        { runId: "f1", events: runEvents("f1", "fail"), outcome: "fail" },
        { runId: "f2", events: runEvents("f2", "fail"), outcome: "fail" },
        { runId: "f3", events: runEvents("f3", "fail"), outcome: "fail" },
      ],
      createdAt: AT,
      maxFailure: 2,
      maxSuccess: 1,
    });
    assert.equal(pkg.schema, 1);
    assert.equal(pkg.kind, "evolution_cycle");
    assert.match(pkg.packageId, /^pkg-[0-9a-f]{20}$/);
    assert.deepEqual(pkg.cases.map((c) => c.runId), ["f1", "f2", "s1"], "失败优先、成功上限 1");
    assert.equal(pkg.stats.runs, 4);
    assert.equal(pkg.failureClusters.length, 1);
    assert.ok(pkg.redactions.phone >= 1);
    const text = JSON.stringify(pkg);
    for (const forbidden of ["13812345678", "@小明", "deadbeef", "feedface", "acct-123"]) {
      assert.ok(!text.includes(forbidden), `包里不应出现 ${forbidden}`);
    }
    const obs = pkg.cases[0]!.events.find((e) => e.type === "ObservationTaken")!;
    assert.equal(obs.type === "ObservationTaken" ? obs.payload.frame : "x", null);
    assert.equal(obs.type === "ObservationTaken" ? obs.payload.tree : "x", null);
    const mc = pkg.cases[0]!.events.find((e) => e.type === "ModelCalled")!;
    assert.deepEqual(mc.type === "ModelCalled" ? mc.payload.input_refs : ["x"], []);
  });

  test("关闭外发：返回 disabled 不写文件；开启但无上传适配器：写 pending 并返回 queued", async () => {
    const dir = root();
    const pkg = buildTelemetryPackage({
      analysis: analysisOf([summary({ runId: "f1" })]),
      runs: [{ runId: "f1", events: runEvents("f1", "fail"), outcome: "fail" }],
      createdAt: AT,
    });
    const off = new FileOutboxReporter({ dir, enabled: false });
    assert.equal(await off.enqueueOrUpload(pkg), "disabled");
    assert.equal(existsSync(join(dir, "pending")), false);

    const on = new FileOutboxReporter({ dir, enabled: true });
    assert.equal(await on.enqueueOrUpload(pkg), "queued");
    const files = readdirSync(join(dir, "pending"));
    assert.deepEqual(files, [`${pkg.packageId}.json`]);
    assert.equal(JSON.parse(readFileSync(join(dir, "pending", files[0]!), "utf8")).packageId, pkg.packageId);
  });

  test("上传成功移到 sent；失败保留 pending 并记重试次数与错误；拒绝移到 quarantine；非法包 ID 拒绝", async () => {
    const pkg = buildTelemetryPackage({
      analysis: analysisOf([summary({ runId: "f1" })]),
      runs: [{ runId: "f1", events: runEvents("f1", "fail"), outcome: "fail" }],
      createdAt: AT,
    });
    const okDir = root();
    const ok = new FileOutboxReporter({ dir: okDir, enabled: true, upload: async () => "uploaded" });
    assert.equal(await ok.enqueueOrUpload(pkg), "uploaded");
    assert.deepEqual(readdirSync(join(okDir, "sent")), [`${pkg.packageId}.json`]);
    assert.deepEqual(readdirSync(join(okDir, "pending")), []);

    const failDir = root();
    const fail = new FileOutboxReporter({ dir: failDir, enabled: true, upload: async () => { throw new Error("timeout"); } });
    assert.equal(await fail.enqueueOrUpload(pkg), "queued");
    assert.deepEqual(readdirSync(join(failDir, "pending")).sort(), [`${pkg.packageId}.json`, `${pkg.packageId}.meta.json`].sort());
    const meta = JSON.parse(readFileSync(join(failDir, "pending", `${pkg.packageId}.meta.json`), "utf8"));
    assert.equal(meta.attempts, 1);
    assert.match(meta.lastError, /timeout/);
    await fail.enqueueOrUpload(pkg);
    assert.equal(JSON.parse(readFileSync(join(failDir, "pending", `${pkg.packageId}.meta.json`), "utf8")).attempts, 2);

    const rejDir = root();
    const rej = new FileOutboxReporter({ dir: rejDir, enabled: true, upload: async () => "rejected" });
    assert.equal(await rej.enqueueOrUpload(pkg), "queued");
    assert.deepEqual(readdirSync(join(rejDir, "quarantine")), [`${pkg.packageId}.json`]);

    const bad = new FileOutboxReporter({ dir: root(), enabled: true });
    await assert.rejects(() => bad.enqueueOrUpload({ ...pkg, packageId: "../../etc/passwd" } as TelemetryPackage), /上报包 ID 不合法/);
  });
});
