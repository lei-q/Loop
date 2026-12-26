import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { KnowledgeStore } from "../knowledge/store.ts";
import { playbookState } from "../knowledge/playbook.ts";
import { recordReuseOutcome } from "./reuse-feedback.ts";

/**
 * 执行模式的复用回写：一次运行结束后，把它对命中的 playbook 的结果记进知识库。
 * 只要运行命中了流程、又没有环境关口干扰，就记一次——成功记成功，失败记失败。
 */

const APP = "com.demo.app";
const ACC = { kind: "account", account_id: "acc" } as const;
const now = Date.parse("2026-12-10T06:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function kdir(): string {
  return mkdtempSync(join(tmpdir(), "reuse-feedback-"));
}

const STEPS = [
  { from: "home", action: { primitive: "act.tap", args: {}, target: { text: "我" } }, to: "mine" },
  { from: "mine", action: { primitive: "act.tap", args: {}, target: { text: "设置" } }, to: "settings" },
] as const;

function storeWith(outcomes: Array<{ at: number; success: boolean; runId?: string }> = []): { store: KnowledgeStore; dir: string } {
  const dir = kdir();
  const store = KnowledgeStore.open(dir);
  store.admit(
    {
      app: APP,
      nodes: [
        { id: "home", name: "首页", kind: null, fingerprints: [], deepLink: null, isHome: true, lastVerifiedVersion: null },
        { id: "mine", name: "我的", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null },
        { id: "settings", name: "设置", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null },
      ],
      playbooks: [{ id: "pb-1", app: APP, template: "进设置", steps: STEPS.map((s) => ({ ...s })) }],
    },
    { source: "exploration", runId: null, judged: "dual_judge" },
    now,
  );
  for (const o of outcomes) {
    store.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-1", success: o.success }] }, { source: "reuse", runId: null, judged: o.success ? "run_verified" : "none" }, o.at);
  }
  return { store, dir };
}

/** 轨迹事件：每一步前一次观察，随后一次动作请求与执行结果。 */
function trail(opts: { steps: number; outcome?: "success" | "fail" | "aborted" | "partial"; commitPoint?: boolean; envGate?: boolean; playbookId?: string | null; failedStep?: number; mode?: "learning" | "execution"; trigger?: "user" | "revalidation" }): unknown[] {
  const pages = ["home", "mine", "settings"];
  const events: unknown[] = [];
  let seq = 1;
  const ev = (type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    events.push({ event_id: `e${seq}`, schema_version: 1, type, run_id: "run-1", seq: seq++, ts: "2026-12-10T06:00:00.000Z", scope: ACC, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload, ...extra });
    return events.at(-1) as { event_id: string };
  };
  ev("RunStarted", { trigger: opts.trigger ?? "user", task_template: null, task_text: "进设置", mode: opts.mode ?? "execution", playbook_id: opts.playbookId === undefined ? "pb-1" : opts.playbookId, pending_action_id: null });
  for (let i = 0; i < opts.steps; i++) {
    ev("ObservationTaken", { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: `A.${pages[i]}`, fingerprint: `fp-${pages[i]}`, node_id: pages[i], temp_page_id: null, screen_visible: true });
    const step = STEPS[i]!;
    const req = ev("ActionRequested", { primitive: step.action.primitive, channel: "L1", args: {}, target: { ...step.action.target }, via_skill: null, inverse: null });
    ev("ActionExecuted", { ok: opts.failedStep !== i, error: opts.failedStep === i ? "控件不可点" : null, screen_changed: true, duration_ms: 300, ...(opts.envGate && i === 0 ? { gate_id: "input_method" } : {}) }, { causation_id: req.event_id });
  }
  if (opts.steps >= STEPS.length) {
    ev("ObservationTaken", { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: "A.settings", fingerprint: "fp-settings", node_id: "settings", temp_page_id: null, screen_visible: true });
  }
  ev("SubgoalStarted", { subgoal_id: "task", description: "进设置", acceptance_rules: [] });
  ev("SubgoalAccepted", { subgoal_id: "task", rule_results: { planner_claimed: true }, claim: "已在设置页" });
  if (opts.commitPoint) {
    ev("PendingActionCreated", { pending_action_id: "pa-1", decision: { verdict: "draft", risk_tier: "R2", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false, reason: "needs_confirmation" }, category: "publish", primitive: "act.tap", intent: { content: "正文", target: "", location: "settings" }, intent_hash: "h1", expires_at: now + 1000 });
  }
  ev("RunFinished", { outcome: opts.outcome ?? "success", self_reported: "success", steps: seq, cost: 0, prelim_failure_tag: null });
  return events;
}

const resolve = (app: string, fp: string) => (app === APP && fp.startsWith("fp-") ? fp.slice(3) : null);

describe("执行模式的复用回写", () => {
  test("走完全部步骤且运行成功：记一次成功，并标出是哪次运行", () => {
    const { store, dir } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2 }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "success");
    const pb = KnowledgeStore.open(dir).playbook("pb-1")!;
    assert.equal(pb.outcomes.length, 1);
    assert.deepEqual({ success: pb.outcomes[0]!.success, runId: pb.outcomes[0]!.runId }, { success: true, runId: "run-1" });
  });

  test("停在提交点（partial）：流程走完全部步骤且生成了草稿，记成功", () => {
    const { store, dir } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2, outcome: "partial", commitPoint: true }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "success");
    assert.match(fb.reason, /提交点/);
    assert.equal(KnowledgeStore.open(dir).playbook("pb-1")!.outcomes.length, 1);
  });

  test("partial 但流程只走了一部分：仍记失败（流程没独自走完）", () => {
    const { store } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 1, outcome: "partial", commitPoint: true }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "failure");
  });

  test("partial 却没有生成草稿：不按到达提交点算，记失败", () => {
    const { store } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2, outcome: "partial", commitPoint: false }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "failure");
  });

  test("运行被中止：不记，中止不说明流程好坏", () => {
    const { store, dir } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2, outcome: "aborted" }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, false);
    assert.match(fb.reason, /中止/);
    assert.equal(KnowledgeStore.open(dir).playbook("pb-1")!.outcomes.length, 0, "中止不该留下结果");
  });

  test("运行失败：记一次失败", () => {
    const { store } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2, outcome: "fail" }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "failure");
  });

  test("只走了部分步骤、后面由模型接手：算这条流程没独自完成，记失败", () => {
    const { store } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 1 }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "failure");
    assert.match(fb.reason, /只走了 1\/2 步/);
  });

  test("某一步执行失败后模型补完：记失败，不按成功算", () => {
    const { store } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2, failedStep: 0 }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, "failure");
  });

  test("有环境关口：不记，环境问题不算在流程头上", () => {
    const { store, dir } = storeWith();
    const fb = recordReuseOutcome({ store, events: trail({ steps: 2, envGate: true }) as never, runId: "run-1", now, resolve });
    assert.equal(fb.recorded, false);
    assert.match(fb.reason, /环境/);
    assert.equal(KnowledgeStore.open(dir).playbook("pb-1")!.outcomes.length, 0);
  });

  test("同一次运行重复回写：只记一次", () => {
    const { store, dir } = storeWith();
    recordReuseOutcome({ store, events: trail({ steps: 2 }) as never, runId: "run-1", now, resolve });
    const again = recordReuseOutcome({ store, events: trail({ steps: 2 }) as never, runId: "run-1", now, resolve });
    assert.equal(again.recorded, false);
    assert.match(again.reason, /已经记过/);
    assert.equal(KnowledgeStore.open(dir).playbook("pb-1")!.outcomes.length, 1);
  });

  test("没有命中流程、或知识库里没有这条流程：不记", () => {
    const { store } = storeWith();
    assert.equal(recordReuseOutcome({ store, events: trail({ steps: 2, playbookId: null }) as never, runId: "run-1", now, resolve }).recorded, false);
    const missing = recordReuseOutcome({ store, events: trail({ steps: 2, playbookId: "pb-none" }) as never, runId: "run-2", now, resolve });
    assert.equal(missing.recorded, false);
    assert.match(missing.reason, /没有这条流程/);
  });

  test("学习模式、或中途降级为学习模式：不记，留给离线复核", () => {
    const { store } = storeWith();
    const learning = recordReuseOutcome({ store, events: trail({ steps: 2, mode: "learning" }) as never, runId: "run-1", now, resolve });
    assert.equal(learning.recorded, false);
    assert.match(learning.reason, /不是执行模式/);
    const downgraded = trail({ steps: 2 });
    (downgraded as unknown as Array<Record<string, unknown>>).splice(2, 0, { event_id: "e-down", schema_version: 1, type: "ModeDowngraded", run_id: "run-2", seq: 100, ts: "2026-12-10T06:00:00.000Z", scope: ACC, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload: { from: "execution", to: "learning", reason: "走偏太多" } });
    const down = recordReuseOutcome({ store, events: downgraded as never, runId: "run-2", now, resolve });
    assert.equal(down.recorded, false);
    assert.match(down.reason, /降级/);
  });

  test("设备断连、模型中断和人工接管不记为流程失效", () => {
    const { store } = storeWith();
    for (const event of [
      { type: "TakeoverStarted", payload: {} },
      { type: "ActionExecuted", payload: { ok: false, error_code: "device_offline" } },
      { type: "ModelCalled", payload: { timed_out: true } },
      { type: "RunInterrupted", payload: {} },
    ]) {
      const events = trail({ steps: 1, outcome: "fail" });
      events.splice(-1, 0, event);
      const fb = recordReuseOutcome({ store, events: events as never, runId: "blocked", now, resolve });
      assert.equal(fb.recorded, false);
    }
    assert.deepEqual(store.playbook("pb-1")!.outcomes, []);
  });

  test("连续成功后失败两次：可信掉回候选", () => {
    const { store, dir } = storeWith([
      { at: now, success: true },
      { at: now, success: true },
      { at: now, success: true },
    ]);
    assert.equal(playbookState(KnowledgeStore.open(dir).playbook("pb-1")!, now), "trusted");
    recordReuseOutcome({ store, events: trail({ steps: 2, outcome: "fail" }) as never, runId: "run-f1", now, resolve });
    recordReuseOutcome({ store, events: trail({ steps: 2, outcome: "fail" }) as never, runId: "run-f2", now, resolve });
    const pb = KnowledgeStore.open(dir).playbook("pb-1")!;
    assert.equal(pb.outcomes.length, 5);
    // 成功 3、失败 2（权重各 2）：(3+1)/(3+2*2+2) = 0.444，低于 0.8
    assert.equal(playbookState(pb, now), "candidate");
  });

  test("run_verified 只放行流程结果：拿它入库新节点、新流程仍被拒", () => {
    const { store } = storeWith();
    assert.throws(() => store.admit({ app: APP, nodes: [{ id: "x", name: "x", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null }] }, { source: "reuse", runId: "run-1", judged: "run_verified" }, now), /双重裁判/);
    assert.throws(() => store.admit({ app: APP, playbooks: [{ id: "pb-2", app: APP, template: "别的任务", steps: STEPS.map((x) => ({ ...x })) }] }, { source: "reuse", runId: "run-1", judged: "run_verified" }, now), /双重裁判/);
  });
});

describe("存疑的流程进复验队列（走真实回写路径）", () => {
  test("离线重放一条失效流程：记两次失败后进入 suspects", () => {
    const dir = mkdtempSync(join(tmpdir(), "pollution-"));
    const store = KnowledgeStore.open(dir);
    const APP = "com.demo";
    store.admit(
      {
        app: APP,
        nodes: [
          { id: "home", name: "首页", kind: null, fingerprints: [], deepLink: null, isHome: true, lastVerifiedVersion: null },
          { id: "next", name: "下一页", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null },
        ],
        playbooks: [{ id: "pb-x", app: APP, template: "t", steps: [{ from: "home", to: "next", action: { primitive: "act.tap", args: {}, target: { text: "下一步" } } }] }],
      },
      { source: "exploration", runId: null, judged: "dual_judge" },
      now,
    );
    // 两次复用失败，走的是与复用回写同一套入库口径
    for (const runId of ["r1", "r2"]) {
      const events = [
        { event_id: "e1", schema_version: 1, type: "RunStarted", run_id: runId, seq: 1, ts: "2026-12-11T00:00:00.000Z", scope: { kind: "account", account_id: "a" }, device_id: null, source: "execution", causation_id: null, subgoal_id: null, payload: { trigger: "user", task_template: null, task_text: "t", mode: "execution", playbook_id: "pb-x", pending_action_id: null } },
        { event_id: "e2", schema_version: 1, type: "RunFinished", run_id: runId, seq: 2, ts: "2026-12-11T00:00:00.000Z", scope: { kind: "account", account_id: "a" }, device_id: null, source: "execution", causation_id: null, subgoal_id: null, payload: { outcome: "fail", self_reported: "unknown", steps: 2, cost: 0, prelim_failure_tag: null } },
      ];
      const fb = recordReuseOutcome({ store, events: events as never, runId, now: now, resolve: () => "home" });
      assert.equal(fb.recorded, "failure", fb.reason);
    }
    assert.deepEqual(KnowledgeStore.open(dir).suspects(now).map((p) => p.id), ["pb-x"]);
  });
});

describe("空闲复验的回写（trigger=revalidation）", () => {
  test("候选流程经三次复验成功晋升可信；被中止的复验不记在流程头上", () => {
    const { store, dir } = storeWith();
    assert.equal(playbookState(KnowledgeStore.open(dir).playbook("pb-1")!, now), "candidate");

    const aborted = recordReuseOutcome({ store, events: trail({ steps: 2, trigger: "revalidation", outcome: "aborted" }) as never, runId: "reval-0", now, resolve });
    assert.equal(aborted.recorded, false);
    assert.match(aborted.reason, /中止/);

    for (const runId of ["reval-1", "reval-2", "reval-3"]) {
      const fb = recordReuseOutcome({ store, events: trail({ steps: 2, trigger: "revalidation" }) as never, runId, now, resolve });
      assert.equal(fb.recorded, "success", fb.reason);
    }
    const pb = KnowledgeStore.open(dir).playbook("pb-1")!;
    assert.equal(pb.outcomes.length, 3);
    assert.equal(playbookState(pb, now), "trusted");
  });
});

test("目标页不符时，即使模型接手完成，导航也不能记成功", () => {
  const { store } = storeWith();
  const wrong = (app:string, fp:string) => fp === "fp-settings" ? "home" : resolve(app, fp);
  const result = recordReuseOutcome({ store, events: trail({ steps: 2 }) as never, runId: "wrong", now, resolve: wrong });
  assert.equal(result.recorded,"failure");
});
