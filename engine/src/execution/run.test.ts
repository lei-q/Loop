import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { AnyTrajectoryEvent, Payloads, Scope } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import { RESUME_WINDOW_MS, Run, RunError, RunRecorder, type Mode, type Trigger } from "./run.ts";

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);

let root: string;
let clock: number;
let writer: TrajectoryWriter;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "run-"));
  clock = T0;
  writer = new TrajectoryWriter({ root, now: () => clock++, fsync: false });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function start(runId: string, trigger: Trigger = "user", mode: Mode = "learning", pendingActionId: string | null = null): RunRecorder {
  return RunRecorder.start(writer, {
    type: "RunStarted",
    run_id: runId,
    scope: ACC,
    device_id: "dev-1",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: { trigger, task_template: null, task_text: "测试任务", mode, playbook_id: null, pending_action_id: pendingActionId },
  });
}

const subgoal = (r: RunRecorder, id: string) =>
  r.record({ type: "SubgoalStarted", source: "execution", causation_id: null, subgoal_id: id, payload: { subgoal_id: id, description: id, acceptance_rules: [] } });
const accept = (r: RunRecorder, id: string) =>
  r.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: id, payload: { subgoal_id: id, rule_results: {} } });
const fail = (r: RunRecorder, id: string) =>
  r.record({ type: "SubgoalFailed", source: "execution", causation_id: null, subgoal_id: id, payload: { subgoal_id: id, rule_results: {} } });

/** 请求 → 判定 →（放行时）执行。返回请求事件的 ID。 */
function act(r: RunRecorder, opts: { primitive?: string; reversible?: boolean; verdict?: "allow" | "block" | "draft"; execute?: boolean } = {}): string {
  const sg = r.run.activeSubgoalId;
  const inverse = opts.reversible ? { primitive: "act.tap", args: { text: "删除" } } : null;
  const req = r.record({
    type: "ActionRequested",
    source: "execution",
    causation_id: null,
    subgoal_id: sg,
    payload: { primitive: opts.primitive ?? "act.tap", channel: "L1", args: {}, target: { text: "加入购物车" }, via_skill: null, inverse },
  });
  const verdict = opts.verdict ?? "allow";
  r.record({
    type: "GuardDecided",
    source: "governance",
    causation_id: req.event_id,
    subgoal_id: sg,
    payload: { verdict, risk_tier: "R1", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false },
  });
  if (verdict === "allow" && opts.execute !== false) {
    r.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: sg, payload: { ok: true, error: null, screen_changed: true, duration_ms: 50 } });
  }
  return req.event_id;
}

const compensate = (r: RunRecorder, actionId: string, ok = true) =>
  r.record({ type: "CompensationExecuted", source: "execution", causation_id: actionId, subgoal_id: null, payload: { for_event_id: actionId, ok, error: ok ? null : "已下架" } });
const completeComp = (r: RunRecorder, failed: string[] = []) =>
  r.record({ type: "CompensationCompleted", source: "execution", causation_id: null, subgoal_id: null, payload: { total: 0, failed } });
const finish = (r: RunRecorder, outcome: Payloads["RunFinished"]["outcome"] = "success") =>
  r.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null, payload: { outcome, self_reported: "unknown", steps: 0, cost: 0, prelim_failure_tag: null } });

function expectRun(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof RunError && e.code === code);
}

describe("子目标与运行模式", () => {
  test("任务提交放行后中断，回执遗失或已点击均禁止重新派发", () => {
    for (const received of [false,true]) {
      const id = "submitted-" + received;
      const rec = start(id,"user","execution");
      subgoal(rec,"s");
      const request = rec.record({type:"ActionRequested",source:"execution",causation_id:null,subgoal_id:"s",
        payload:{primitive:"act.tap",channel:"L1",target:{text:"发送"},args:{},via_skill:null,inverse:null}});
      rec.record({type:"GuardDecided",source:"governance",causation_id:request.event_id,subgoal_id:"s",
        payload:{verdict:"allow",reason:"task_commit",risk_tier:"R3",matched_rules:[],model_judged:false,timed_out:false,autonomy_applied:false}});
      if (received) rec.record({type:"ActionExecuted",source:"execution",causation_id:request.event_id,subgoal_id:"s",
        payload:{ok:true,error:null,screen_changed:true,duration_ms:1}});
      const restored = RunRecorder.resume(root,writer,ACC,id);
      restored.markInterrupted(clock);
      assert.equal(restored.run.recoveryPlan(clock)?.next.kind,"end_and_notify");
      assert.equal(restored.run.outcomeUnknown,!received);
    }
  });
  test("输入或清空已放行但读取结果前退出，恢复仅提示核对，明确未放行的可继续", () => {
    for (const primitive of ["act.input", "act.clear_input"]) {
      for (const verdict of ["allow", "block"] as const) {
        const id = primitive + "-" + verdict;
        const rec = start(id, "user", "execution");
        subgoal(rec, "s1");
        act(rec, { primitive, verdict, execute: false });
        const restored = RunRecorder.resume(root, writer, ACC, id);
        restored.markInterrupted(clock);
        assert.equal(restored.run.recoveryPlan(clock)?.next.kind, verdict === "allow" ? "end_and_notify" : "resume");
        if (verdict === "allow") expectRun(() => act(restored), "outcome_unknown");
      }
    }
  });
  test("未知结果写盘后崩溃，重建运行仍拒绝补偿、续做、重发或重提确认", () => {
    for (const trigger of ["user", "submission", "revalidation"] as const) {
      const rec = start(trigger, trigger, "execution");
      subgoal(rec, "s1");
      act(rec, { reversible: true });
      const request = act(rec, { execute: false });
      rec.record({ type: "ActionExecuted", source: "execution", causation_id: request, subgoal_id: "s1",
        payload: { ok: false, error: "断线", outcome_unknown: true, screen_changed: false, duration_ms: 6 } });
      const restored = RunRecorder.resume(root, writer, ACC, trigger);
      assert.equal(restored.run.outcomeUnknown, true);
      assert.equal(restored.run.recoveryPlan(clock)?.next.kind, "end_and_notify");
      assert.deepEqual(restored.run.compensationsDue(), []);
      expectRun(() => act(restored), "outcome_unknown");
      expectRun(() => finish(restored), "outcome_unknown");
      finish(restored, "fail");
    }
  });

  test("同一时刻只有一个子目标在进行，只能验收当前子目标", () => {
    const r = start("r1");
    subgoal(r, "s1");
    expectRun(() => subgoal(r, "s2"), "subgoal_active");
    expectRun(() => accept(r, "s9"), "not_active_subgoal");
    accept(r, "s1");
    subgoal(r, "s2");
    expectRun(() => subgoal(r, "s1"), "subgoal_active");
  });

  test("运行模式只能从执行模式降为学习模式，而且只能降一次", () => {
    const r = start("r2", "user", "execution");
    const down = () => r.record({ type: "ModeDowngraded", source: "execution", causation_id: null, subgoal_id: null, payload: { from: "execution", to: "learning", reason: "偏离" } });
    down();
    assert.equal(r.run.mode, "learning");
    expectRun(down, "bad_mode_switch");
  });
});

describe("动作必须先经守卫放行", () => {
  test("被拦截的动作不能执行；同一个请求不能执行两次；判定必须对应请求", () => {
    const r = start("r3");
    subgoal(r, "s1");
    const blocked = act(r, { verdict: "block" });
    expectRun(
      () => r.record({ type: "ActionExecuted", source: "execution", causation_id: blocked, subgoal_id: "s1", payload: { ok: true, error: null, screen_changed: false, duration_ms: 1 } }),
      "not_allowed",
    );
    const ok = act(r);
    expectRun(
      () => r.record({ type: "ActionExecuted", source: "execution", causation_id: ok, subgoal_id: "s1", payload: { ok: true, error: null, screen_changed: false, duration_ms: 1 } }),
      "already_executed",
    );
    expectRun(
      () => r.record({ type: "GuardDecided", source: "governance", causation_id: "nope", subgoal_id: "s1", payload: { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false } }),
      "no_request",
    );
  });

  test("等待协助和人工接管期间不能执行动作", () => {
    const r = start("r4");
    subgoal(r, "s1");
    r.record({
      type: "AssistanceRequested",
      source: "execution",
      causation_id: null,
      subgoal_id: "s1",
      payload: { kind: "security", what: "输入验证码", why: "登录", completion_condition: "进入首页", timeout_s: 300, notify_targets: [] },
    });
    expectRun(() => act(r), "paused");
    r.record({ type: "TakeoverStarted", source: "execution", causation_id: null, subgoal_id: null, payload: { by: "user" } });
    assert.equal(r.run.status, "taken_over");
    r.record({ type: "TakeoverEnded", source: "execution", causation_id: null, subgoal_id: null, payload: { by: "user" } });
    assert.equal(r.run.status, "awaiting_assistance");
    r.record({ type: "AssistanceResolved", source: "execution", causation_id: null, subgoal_id: "s1", payload: { outcome: "completed", detected_by: "rule" } });
    act(r);
  });
});

describe("补偿", () => {
  test("用户任务：只补偿学习模式下没被验收的子目标里的动作，结束前必须先补偿", () => {
    const r = start("r5", "user", "learning");
    subgoal(r, "wrong-path");
    const detour = act(r, { reversible: true });
    fail(r, "wrong-path");
    subgoal(r, "add-item");
    act(r, { reversible: true });
    accept(r, "add-item");

    assert.deepEqual(r.run.compensationsDue().map((c) => c.actionEventId), [detour]);
    expectRun(() => finish(r), "compensation_incomplete");
    expectRun(() => completeComp(r), "compensation_incomplete");
    compensate(r, detour);
    expectRun(() => finish(r), "compensation_incomplete");
    completeComp(r);
    finish(r);
    assert.equal(r.run.status, "finished");
  });

  test("执行模式下的动作不补偿", () => {
    const r = start("r6", "user", "execution");
    subgoal(r, "s1");
    act(r, { reversible: true });
    fail(r, "s1");
    assert.deepEqual(r.run.compensationsDue(), []);
    finish(r, "fail");
  });

  test("空闲复验：全部可逆动作都补偿，按执行的逆序", () => {
    const r = start("r7", "revalidation", "learning");
    subgoal(r, "s1");
    const a = act(r, { reversible: true });
    const b = act(r, { reversible: true });
    accept(r, "s1");
    assert.deepEqual(r.run.compensationsDue().map((c) => c.actionEventId), [b, a]);
  });

  test("补偿失败也要记录，记录后可以结束", () => {
    const r = start("r8", "revalidation", "learning");
    subgoal(r, "s1");
    const a = act(r, { reversible: true });
    accept(r, "s1");
    compensate(r, a, false);
    expectRun(() => compensate(r, a), "already_compensated");
    completeComp(r, [a]);
    finish(r);
  });
});

describe("从轨迹重建", () => {
  test("重建后的状态与原来一致", () => {
    const r = start("r9", "user", "learning");
    subgoal(r, "s1");
    const detour = act(r, { reversible: true });
    fail(r, "s1");
    subgoal(r, "s2");
    act(r);
    accept(r, "s2");
    subgoal(r, "s3");

    const back = RunRecorder.resume(root, writer, ACC, "r9").run;
    assert.equal(back.lastSeq, r.run.lastSeq);
    assert.equal(back.executedSteps, 2);
    assert.equal(back.mode, "learning");
    assert.equal(back.activeSubgoalId, "s3");
    assert.deepEqual(back.acceptedSubgoals, ["s2"]);
    assert.deepEqual(back.compensationsDue().map((c) => c.actionEventId), [detour]);
  });

  test("seq 不连续的历史拒绝重建", () => {
    const r = start("r10");
    subgoal(r, "s1");
    accept(r, "s1");
    const events = readRun(root, ACC, "r10").events;
    const gapped = [events[0]!, events[2]!] as AnyTrajectoryEvent[];
    expectRun(() => Run.fromEvents(gapped), "bad_seq");
  });
});

describe("中断恢复（D-12）", () => {
  test("学习模式的运行：先补偿，再以 aborted 结束；补偿前不能做别的事", () => {
    const r = start("r11", "user", "learning");
    subgoal(r, "s1");
    const a = act(r, { reversible: true });
    // 主机崩溃，重启
    clock += 60_000;
    const back = RunRecorder.resume(root, writer, ACC, "r11");
    back.markInterrupted(clock);
    const plan = back.run.recoveryPlan(clock)!;
    assert.deepEqual(plan.compensations.map((c) => c.actionEventId), [a]);
    assert.deepEqual(plan.next, { kind: "end", outcome: "aborted" });
    expectRun(() => subgoal(back, "s2"), "interrupted");
    compensate(back, a);
    completeComp(back);
    finish(back, "aborted");
  });

  test("用户任务在续做窗口内：从最后一个已验收的子目标之后继续", () => {
    const r = start("r12", "user", "execution");
    subgoal(r, "s1");
    act(r);
    accept(r, "s1");
    subgoal(r, "s2");
    act(r);
    clock += RESUME_WINDOW_MS - 5_000;
    const back = RunRecorder.resume(root, writer, ACC, "r12");
    back.markInterrupted(clock);
    const plan = back.run.recoveryPlan(clock)!;
    assert.deepEqual(plan.compensations, []);
    assert.deepEqual(plan.next, { kind: "resume", afterSubgoalId: "s1" });
    back.record({ type: "RunResumed", source: "execution", causation_id: null, subgoal_id: null, payload: { from_subgoal_id: "s1" } });
    assert.equal(back.run.status, "running");
    assert.equal(back.run.activeSubgoalId, null);
    subgoal(back, "s2-retry");
  });

  test("用户任务超出续做窗口：结束并告知已完成的步骤；补写中断事件不影响窗口计算", () => {
    const r = start("r13", "user", "execution");
    subgoal(r, "s1");
    accept(r, "s1");
    clock += RESUME_WINDOW_MS + 1;
    const back = RunRecorder.resume(root, writer, ACC, "r13");
    back.markInterrupted(clock);
    assert.deepEqual(back.run.recoveryPlan(clock)!.next, { kind: "end_and_notify", acceptedSubgoals: ["s1"] });
  });

  test("提交任务中断：退回待确认，不续做", () => {
    start("r14", "submission", "execution", "pa-1");
    const back = RunRecorder.resume(root, writer, ACC, "r14");
    back.markInterrupted(clock);
    assert.deepEqual(back.run.recoveryPlan(clock)!.next, { kind: "return_pending", pendingActionId: "pa-1" });
    expectRun(() => back.record({ type: "RunResumed", source: "execution", causation_id: null, subgoal_id: null, payload: { from_subgoal_id: "x" } }), "not_resumable");
  });

  test("等待协助中崩溃也能标记中断；已结束的运行没有恢复计划", () => {
    const r = start("r15");
    r.record({
      type: "AssistanceRequested",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { kind: "knowledge", what: "示范下单", why: "不会做", completion_condition: "到达结算页", timeout_s: 600, notify_targets: [] },
    });
    const back = RunRecorder.resume(root, writer, ACC, "r15");
    assert.ok(back.markInterrupted(clock));
    assert.equal(back.run.status, "interrupted");

    const done = start("r16");
    finish(done);
    assert.equal(done.run.recoveryPlan(clock), null);
    assert.equal(done.markInterrupted(clock), null);
  });
});
