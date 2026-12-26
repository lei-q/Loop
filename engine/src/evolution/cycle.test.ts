import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TrajectoryReporter, TelemetryPackage } from "../feedback/telemetry.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { TrajectoryWriter } from "../trajectory/writer.ts";
import { effectsFor, feedbackSnapshots, runEvolutionCycle } from "./cycle.ts";
import { summarizeRun } from "./telemetry.ts";
import { ProcessedLedger } from "./evolver.ts";
import { ProposalQueue } from "./proposals.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const APP = "com.xingin.xhs";

test("搜索对照含未命中、接管、中止与环境故障，排除旧授权、错误布局、影子和复验", () => {
  const profile = { version: "9.49.0", language: "zh", layout: "portrait" };
  const offer = {
    installationId: "test",
    appHash: "app-test",
    bundleId: "bnd-0000000000000000",
    arm: "update" as const,
    revision: 4,
    expires: NOW + 1000,
    profiles: [profile],
  };
  function row(runId: string) {
    const events = [
      {
        type: "RunStarted",
        ts: new Date(runId === "old" ? NOW - 5000 : NOW).toISOString(),
        payload: {
          trigger: runId === "trial" ? "revalidation" : "user",
          origin: runId === "shadow" ? "shadow" : "chat",
          target_app: APP,
          task_text: "搜索「测试」",
          app_environment: { version: profile.version, locale: "zh-CN" },
        },
      },
      {
        type: "ObservationTaken",
        payload: { package: APP, features: { layout: runId === "wrong" ? "landscape" : "portrait" } },
      },
      ...(runId === "human" ? [{ type: "TakeoverStarted", payload: { by: "user" } }] : []),
      {
        type: "RunFinished",
        ts: new Date(NOW + 200).toISOString(),
        payload: {
          verification: runId === "miss" ? "passed" : "failed",
          outcome: runId === "miss" ? "success" : runId === "aborted" ? "aborted" : "fail",
          steps: 1,
          cost: 0,
          prelim_failure_tag: runId === "env" ? "environment" : null,
        },
      },
    ] as AnyTrajectoryEvent[];
    return { events, summary: summarizeRun({ runId, events })! };
  }
  const effects = effectsFor(
    ["miss", "miss", "env", "aborted", "human", "wrong", "old", "trial", "shadow"].map(row),
    APP,
    offer,
    NOW,
  );
  assert.equal(effects.length, 1);
  const [r] = effects;
  assert.deepEqual([r!.eligible, r!.hit, r!.verified, r!.human, r!.aborted, r!.environment], [4, 0, 1, 1, 1, 1]);
});

const searchOffer = {
  installationId: "test", appHash: "app-test", bundleId: "bnd-0000000000000000",
  arm: "update" as const, revision: 4, expires: NOW + 1000,
  profiles: [{ version: "9.49.0", language: "zh", layout: "portrait" }],
};

function searchFailure(steps: object[], index: number) {
  const events = [
    { type: "RunStarted", ts: new Date(NOW).toISOString(), payload: {
      trigger: "user", origin: "chat", target_app: APP, task_text: "搜索「台灯」",
      app_environment: { version: "9.49.0", locale: "zh-CN" },
    } },
    ...steps,
    { type: "RunFinished", ts: new Date(NOW + 200).toISOString(), payload: {
      outcome: "fail", steps: 1, cost: 0, prelim_failure_tag: "environment",
    } },
  ] as AnyTrajectoryEvent[];
  return { events, summary: summarizeRun({ runId: "search-" + index, events })! };
}

test("灰度采用首个明确的目标布局，启动空帧不漏计，旋转和其他应用不能改变分组", () => {
  const frame = (pkg: string, layout?: string) => ({
    type: "ObservationTaken",
    payload: { package: pkg, features: layout ? { layout } : undefined },
  });
  const portrait = frame(APP, "portrait");
  const landscape = frame(APP, "landscape");
  const missing = frame(APP);
  const other = frame("other.app", "portrait");
  const rows = [
    [missing, portrait],
    [frame(APP, "unknown"), other, portrait],
    [other, landscape, portrait],
    [missing, other],
    [portrait, landscape],
  ].map(searchFailure);
  const effect = effectsFor(rows, APP, { ...searchOffer, arm: "control" }, NOW);
  assert.deepEqual(effect.map(e => [e.eligible, e.environment]), [[3, 3]]);
});

test("灰度模型接手只统计相应包偏离后的执行决策", () => {
  const { bundleId } = searchOffer;
  const replay = { kind: "skill", id: "entry", version: bundleId, bundle_id: bundleId, step: 1, total: 1 };
  const decision = { type: "ModelCalled", payload: { role: "execution_decision" } };
  const judge = { type: "ModelCalled", payload: { role: "judging" } };
  const deviation = { type: "Escalated", payload: { replay } };
  const otherId = "bnd-1111111111111111";
  const other = { type: "Escalated", payload: { replay: { ...replay, version: otherId, bundle_id: otherId } } };
  const frame = { type: "ObservationTaken", payload: { package: APP, features: { layout: "portrait" } } };
  const tap = { type: "ActionRequested", event_id: "tap", payload: { primitive: "act.tap", replay } };
  const rows = [
    [frame, tap, decision, deviation, judge],
    [frame, tap, other, decision, deviation],
    [frame, tap, deviation, decision, decision],
  ].map(searchFailure);
  const effect = effectsFor(rows, APP, searchOffer, NOW);
  assert.deepEqual(effect.map(e => [e.eligible, e.hit, e.fallback, e.decisions, e.reviews]), [[3, 3, 1, 4, 1]]);
});

test("真实任务来源互斥，模型补做与回放只计总量，实验和复验排除", () => {
  function row(runId: string, start: object, events: object[] = []) {
    const trace = [
      { type: "RunStarted", payload: { trigger: "user", target_app: APP, origin: "chat", ...start } },
      ...events,
      { type: "RunFinished", ts: new Date(NOW).toISOString(), payload: { outcome: "success", steps: 1, cost: 0 } },
    ] as AnyTrajectoryEvent[];
    return { events: trace, summary: summarizeRun({ runId, events: trace })! };
  }
  const deviation = {
    type: "Escalated",
    payload: { replay: { kind: "skill", id: "demo", version: "1", total: 1, step: 1 } },
  };
  const model = { type: "ModelCalled", payload: { role: "execution_decision" } };
  const rows = [
    row("chat", {}),
    row("chat", {}),
    row("job", { origin: "job" }),
    row("old", { playbook_id: "pb" }),
    row("partial", {}, [deviation, model]),
    row("late", {}, [model, deviation]),
    row("manual", {}, [{ type: "TakeoverStarted", payload: {} }]),
    row("uncertain", {}, [{ type: "ActionExecuted", payload: { outcome_unknown: true } }]),
    row("via", {}, [{ type: "ActionRequested", payload: { via_skill: { skill_id: "x" } } }]),
    row("trial", { trigger: "revalidation" }),
    row("shadow", { origin: "shadow" }),
    row("experiment", { read_only: true }),
    row("demo", { demonstration_run_id: "human" }),
    row("submit", { trigger: "submission" }),
  ];
  for (const samples of [true, false]) {
    const { telemetry } = feedbackSnapshots(rows, APP, samples, NOW)[0]!;
    assert.deepEqual(telemetry.stats.traffic, {
      direct: 1,
      scheduled: 1,
      reuse: 3,
      fallback: 1,
      human: 1,
      uncertain: 1,
    });
    assert.equal(telemetry.stats.runs, 8);
    assert.equal(telemetry.stats.success, 8);
    assert.deepEqual(telemetry.stats.successExperiences, []);
    assert.deepEqual(
      telemetry.cases.map((c) => c.runId),
      samples ? ["chat", "job"] : [],
    );
  }
});

function writeRun(root: string, runId: string, outcome: "success" | "fail", tag: string | null): void {
  const writer = new TrajectoryWriter({ root, now: () => NOW, fsync: false });
  const scope = { kind: "account" as const, account_id: "acc-a" };
  const base = { run_id: runId, scope, device_id: null, source: "execution" as const, causation_id: null, subgoal_id: null };
  writer.append({ ...base, type: "RunStarted", payload: { trigger: "user", task_template: null, task_text: "联系 13812345678", mode: "execution", playbook_id: null, pending_action_id: null } } as never);
  writer.append({ ...base, type: "ObservationTaken", payload: { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: "A", fingerprint: "fp", node_id: null, temp_page_id: null, screen_visible: true, texts: [] } } as never);
  writer.append({ ...base, type: "RunFinished", payload: { outcome, self_reported: outcome, steps: 2, cost: 0.01, prelim_failure_tag: tag } } as never);
}

function tmp(): { traj: string; knowledge: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "loop-cycle-"));
  return { traj: join(root, "trajectory"), knowledge: join(root, "knowledge"), state: join(root, "evolution") };
}

const pass = { review: async () => ({ pass: true, reason: "ok" }) };
const failTag = { review: async () => ({ primary: "perception" as const, secondary: null, rootSeq: 1, reason: "看错" }) };

function fakeReporter(sink: TelemetryPackage[]): TrajectoryReporter {
  return {
    async enqueueOrUpload(pkg) {
      sink.push(pkg);
      return "queued";
    },
  };
}

describe("进化周期入口（Task 5）", () => {
  test("一次周期：摘要、快照、失败簇、提案、周期报告落盘；dry-run 不写文件", async () => {
    const { traj, knowledge, state } = tmp();
    for (let i = 0; i < 3; i++) writeRun(traj, `p${i}`, "fail", "perception");
    writeRun(traj, "ok1", "success", null);
    const store = KnowledgeStore.open(knowledge);
    const pkgs: TelemetryPackage[] = [];
    const dry = await runEvolutionCycle({ trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW, dryRun: true, store, review: pass, failureReviewer: failTag, reporter: fakeReporter(pkgs) });
    assert.equal(dry.report.processed, 4);
    assert.equal(dry.report.failureClusters, 1);
    assert.equal(existsSync(join(state, "snapshot.json")), false, "dry-run 不写文件");
    assert.equal(existsSync(join(state, "processed.json")), false);
    assert.equal(existsSync(knowledge), false);
    assert.equal(pkgs.length, 0);

    const { report } = await runEvolutionCycle({ trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW, store, review: pass, failureReviewer: failTag, reporter: fakeReporter(pkgs) });
    assert.equal(report.processed, 4);
    assert.equal(report.failureClusters, 1);
    assert.equal(report.reportQueued, true);
    assert.equal(pkgs.length, 1);
    const snap = JSON.parse(readFileSync(join(state, "snapshot.json"), "utf8"));
    assert.equal(snap.runs, 4);
    assert.equal(snap.failure, 3);
    const clusters = JSON.parse(readFileSync(join(state, "failure-clusters.json"), "utf8"));
    assert.equal(clusters[0].primary, "perception");
    const cycleReport = JSON.parse(readFileSync(join(state, "cycle-report.json"), "utf8"));
    assert.equal(cycleReport.cycleId, report.cycleId);
    // 包内已脱敏
    const text = JSON.stringify(pkgs[0]);
    assert.ok(!text.includes("13812345678"));
    assert.ok(!text.includes("acc-a"));
  });

  test("同一周期重跑：不重复计数、不重复建提案", async () => {
    const { traj, knowledge, state } = tmp();
    for (let i = 0; i < 3; i++) writeRun(traj, `f${i}`, "fail", "perception");
    const store = KnowledgeStore.open(knowledge);
    const a = await runEvolutionCycle({ trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW, store, review: pass, failureReviewer: failTag });
    const b = await runEvolutionCycle({ trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW + 1000, store, review: pass, failureReviewer: failTag });
    assert.equal(b.report.processed, 0, "已处理的运行不再入库");
    assert.equal(b.report.proposalsCreated, 0, "同 key + trigger 不重复建提案");
    const snap = JSON.parse(readFileSync(join(state, "snapshot.json"), "utf8"));
    assert.equal(snap.runs, 3);
    const queue = ProposalQueue.open(join(state, "proposals.json"));
    assert.equal(queue.list().length, a.report.proposalsCreated);
  });

  test("裁判不可用：成功留待复核、失败归因待研究，都不写入处理账本", async () => {
    const { traj, knowledge, state } = tmp();
    writeRun(traj, "ok1", "success", null);
    writeRun(traj, "bad1", "fail", null);
    const store = KnowledgeStore.open(knowledge);
    const { report } = await runEvolutionCycle({
      trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW, store,
      review: { review: async () => ({ pass: false, reason: "超时", unavailable: true }) },
      failureReviewer: { review: async () => ({ unavailable: "超时" }) },
    });
    assert.equal(report.awaitingReview, 1);
    assert.equal(report.awaitingAttribution, 1);
    const processedFile = join(state, "processed.json");
    const processed = existsSync(processedFile) ? JSON.parse(readFileSync(processedFile, "utf8")) : {};
    assert.deepEqual(Object.keys(processed), []);
  });

  test("限量扫描轮转待处理任务，保存待复核原因并在重启后补齐", async () => {
    const { traj, knowledge, state } = tmp();
    writeRun(traj, "a", "success", null);
    writeRun(traj, "b", "fail", null);
    writeRun(traj, "c", "success", null);
    const pkgs: TelemetryPackage[] = [];
    const opts = {
      trajectoryRoot: traj,
      knowledgeDir: knowledge,
      stateDir: state,
      now: NOW,
      reporter: fakeReporter(pkgs),
      maxRuns: 1,
    };
    const ledger = () => ProcessedLedger.open(join(state, "processed.json"));
    await assert.rejects(runEvolutionCycle({ ...opts, maxRuns: -1 }), /上限/);
    assert.equal((await runEvolutionCycle({ ...opts, dryRun: true })).report.processed, 1);
    assert.equal(existsSync(state), false);
    for (let i = 0; i < 3; i++) {
      const result = await runEvolutionCycle({ ...opts, now: NOW + i });
      assert.equal(result.report.processed, 1);
      assert.equal(result.analysis.snapshot.runs, 3);
      assert.equal(pkgs[i]?.cases.length, 3);
    }
    assert.equal(ledger().deferred("a")?.kind, "review");
    assert.equal(ledger().deferred("b")?.kind, "attribution");
    assert.equal(ledger().deferred("c")?.reason, "unconfigured");
    const review = {
      review: async () => {
        throw Error("private");
      },
    };
    assert.equal((await runEvolutionCycle({ ...opts, review, now: NOW + 4 })).report.awaitingReview, 1);
    assert.equal(ledger().deferred("a")?.reason, "unavailable");
    assert.doesNotMatch(readFileSync(join(state, "processed-pending.json"), "utf8"), /private|13812345678/);
    const complete = await runEvolutionCycle({
      ...opts,
      review: pass,
      failureReviewer: failTag,
      maxRuns: 3,
      now: NOW + 5,
    });
    assert.equal(complete.report.processed, 3);
    for (const id of ["a", "b", "c"]) {
      assert.ok(ledger().has(id));
      assert.equal(ledger().deferred(id), undefined);
    }
    assert.equal((await runEvolutionCycle(opts)).report.processed, 0);
    assert.equal(JSON.parse(readFileSync(join(state, "cycle-report.json"), "utf8")).cycleId, complete.report.cycleId);
  });

  test("并发扫描同一运行只调用一次复核，另一个周期仍能保存新增摘要", async () => {
    const { traj, knowledge, state } = tmp();
    writeRun(traj, "first", "success", null);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let calls = 0;
    const review = {
      review: async () => {
        calls++;
        await gate;
        return { pass: true, reason: "ok" };
      },
    };
    const opts = { trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW, review };
    const first = runEvolutionCycle(opts);
    assert.equal(calls, 1);
    writeRun(traj, "second", "success", null);
    const concurrent = await runEvolutionCycle({ ...opts, now: NOW + 1 });
    assert.equal(concurrent.analysis.snapshot.runs, 2);
    resume();
    await first;
    assert.equal(calls, 1);
    assert.equal(
      JSON.parse(readFileSync(join(state, "snapshot.json"), "utf8")).generatedAt,
      concurrent.report.startedAt,
    );
    await runEvolutionCycle({ ...opts, now: NOW + 2 });
    assert.equal(calls, 2);
    assert.equal(JSON.parse(readFileSync(join(state, "snapshot.json"), "utf8")).runs, 2);
  });

  test("上报失败只记 warnings，不中断周期", async () => {
    const { traj, knowledge, state } = tmp();
    writeRun(traj, "ok1", "success", null);
    const store = KnowledgeStore.open(knowledge);
    const { report } = await runEvolutionCycle({
      trajectoryRoot: traj, knowledgeDir: knowledge, stateDir: state, now: NOW, store, review: pass,
      reporter: { async enqueueOrUpload() { throw new Error("disk full"); } },
    });
    assert.equal(report.reportQueued, false);
    assert.match(report.warnings.join("；"), /disk full/);
    assert.equal(existsSync(join(state, "snapshot.json")), true, "统计仍然落盘");
  });
});
