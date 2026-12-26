import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Scope } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import { PrimitiveManifest, RuleBook } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { classify, decide, GuardService, type GuardInput } from "../governance/guard.ts";
import { InMemoryPendingActions, PendingAction } from "../governance/pending-action.ts";
import type { TargetElement } from "../trajectory/events.ts";
import type { LoopDeps, Observation, Observer, Planner, TaskSpec } from "./loop.ts";
import { recoverRun, sweepUnfinished } from "./recovery.ts";
import { RESUME_WINDOW_MS, RunRecorder, type Mode } from "./run.ts";

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
let root: string;
let clock: number;
let writer: TrajectoryWriter;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-"));
  clock = T0;
  writer = new TrajectoryWriter({ root, now: () => clock++, fsync: false });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function start(runId: string, mode: Mode = "learning"): RunRecorder {
  const r = RunRecorder.start(writer, {
    type: "RunStarted",
    run_id: runId,
    scope: ACC,
    device_id: "dev-1",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: { trigger: "user", task_template: null, task_text: "测试", mode, playbook_id: null, pending_action_id: null },
  });
  r.record({ type: "SubgoalStarted", source: "execution", causation_id: null, subgoal_id: "s", payload: { subgoal_id: "s", description: "s", acceptance_rules: [] } });
  return r;
}

function reversibleAct(r: RunRecorder): void {
  const req = r.record({ type: "ActionRequested", source: "execution", causation_id: null, subgoal_id: "s", payload: { primitive: "act.tap", channel: "L1", args: {}, target: { text: "加入购物车" }, via_skill: null, inverse: { primitive: "act.tap", args: { text: "删除" } } } });
  r.record({ type: "GuardDecided", source: "governance", causation_id: req.event_id, subgoal_id: "s", payload: { verdict: "allow", risk_tier: "R1", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false } });
  r.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: "s", payload: { ok: true, error: null, screen_changed: true, duration_ms: 1 } });
}

const types = (runId: string) => readRun(root, ACC, runId).events.map((e) => e.type);
const later = () => T0 + RESUME_WINDOW_MS + 60_000;

describe("清理没有正常结束的运行", () => {
  test("停摆的学习模式运行、没有要补偿的：标为中断并以 aborted 结束", () => {
    start("a");
    const [r] = sweepUnfinished(root, writer, { now: later() });
    assert.equal(r!.result, "aborted");
    assert.deepEqual(types("a").slice(-2), ["RunInterrupted", "RunFinished"]);
    const fin = readRun(root, ACC, "a").events.at(-1)!;
    assert.ok(fin.type === "RunFinished" && fin.payload.outcome === "aborted");
  });

  test("有要补偿的动作：只标为中断，留给能操作设备的恢复流程", () => {
    reversibleAct(start("b"));
    const [r] = sweepUnfinished(root, writer, { now: later() });
    assert.equal(r!.result, "needs_recovery");
    assert.equal(r!.plan.compensations.length, 1);
    assert.deepEqual([r!.scope, r!.deviceId], [ACC, "dev-1"], "带上作用域与设备：恢复只能在原设备上做，补偿不能落到别的设备上");
    assert.equal(types("b").at(-1), "RunInterrupted");
    assert.deepEqual(sweepUnfinished(root, writer, { now: later() + 1 }).map((x) => x.result), ["needs_recovery"], "再扫一次不会重复写中断");
    assert.equal(types("b").filter((t) => t === "RunInterrupted").length, 1);
  });

  test("最近还在写事件的运行（可能在另一个进程里跑）不动；已结束的不动", () => {
    start("c");
    const done = start("d");
    done.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null, payload: { outcome: "success", self_reported: "unknown", steps: 2, cost: 0, prelim_failure_tag: null } });
    assert.deepEqual(sweepUnfinished(root, writer, { now: T0 + 60_000 }), []);
    assert.equal(types("c").at(-1), "SubgoalStarted");
  });
});

// ---------------------------------------------------------------------------
// 恢复（接上设备后）
// ---------------------------------------------------------------------------

class Phone implements Observer, Executor {
  page = "shop";
  calls: string[] = [];
  failCompensation = false;
  async observe(): Promise<Observation> {
    return { package: "com.example", activity: this.page, fingerprint: `fp-${this.page}`, texts: [this.page], inputFocused: false, composerText: null, pageKind: null };
  }
  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
    const label = target?.text ?? String(args["text"] ?? "");
    this.calls.push(`${primitive}:${label}`);
    if (label === "删除" && this.failCompensation) return { ok: false, error: "商品已下架" };
    if (label === "结算") this.page = "done";
    return { ok: true, error: null };
  }
}

function recoveryDeps(phone: Phone) {
  const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone);
  return { root, writer, gateway, observer: phone, pending: new InMemoryPendingActions(), now: () => clock };
}

const accept = (r: RunRecorder, id: string) => r.record({ type: "SubgoalAccepted", source: "execution", causation_id: null, subgoal_id: id, payload: { subgoal_id: id, rule_results: {} } });

describe("恢复中断的运行", () => {
  test("学习模式、有要补偿的动作：经网关补偿，再以 aborted 结束", async () => {
    reversibleAct(start("r1"));
    const phone = new Phone();
    clock = later();
    const res = await recoverRun(recoveryDeps(phone), ACC, "r1");
    assert.equal(res!.outcome, "ended");
    assert.equal(res!.compensated, 1);
    assert.deepEqual(phone.calls, ["act.tap:删除"]);
    assert.deepEqual(types("r1").slice(-4), ["RunInterrupted", "CompensationExecuted", "CompensationCompleted", "RunFinished"]);
  });

  function obsThenReversible(runId: string, activity: string): void {
    const r = start(runId);
    r.record({ type: "ObservationTaken", source: "execution", causation_id: null, subgoal_id: "s", payload: { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: "com.example", activity, fingerprint: `fp-${activity}`, node_id: null, temp_page_id: null, screen_visible: true } });
    reversibleAct(r);
  }

  test("补偿执行了但页面没回到动作之前：记为失败，交给人检查（真机：按返回只收起了键盘）", async () => {
    obsThenReversible("v1", "cart");
    clock = later();
    const res = await recoverRun(recoveryDeps(new Phone()), ACC, "v1");
    assert.equal(res!.compensationFailed.length, 1);
    const ce = readRun(root, ACC, "v1").events.find((e) => e.type === "CompensationExecuted");
    assert.ok(ce && ce.type === "CompensationExecuted" && !ce.payload.ok);
    assert.match(ce.payload.error!, /页面没有回到动作之前/);
  });

  test("补偿后回到了动作之前的页面：记为成功", async () => {
    obsThenReversible("v2", "shop");
    clock = later();
    const res = await recoverRun(recoveryDeps(new Phone()), ACC, "v2");
    assert.deepEqual(res!.compensationFailed, []);
  });

  test("补偿失败照样记下并告知，不阻塞结束", async () => {
    reversibleAct(start("r2"));
    const phone = new Phone();
    phone.failCompensation = true;
    clock = later();
    const res = await recoverRun(recoveryDeps(phone), ACC, "r2");
    assert.equal(res!.compensationFailed.length, 1);
    assert.equal(types("r2").at(-1), "RunFinished");
  });

  function executionRunWithFirstAccepted(runId: string): void {
    const r = start(runId, "execution");
    accept(r, "s");
    r.record({ type: "SubgoalStarted", source: "execution", causation_id: null, subgoal_id: "pay", payload: { subgoal_id: "pay", description: "pay", acceptance_rules: [] } });
  }

  const task = (runId: string): TaskSpec => ({
    runId,
    scope: ACC,
    deviceId: "dev-1",
    trigger: "user",
    mode: "execution",
    taskText: "测试",
    subgoals: [
      { id: "s", description: "已完成", acceptanceRules: [], accept: () => true },
      { id: "pay", description: "去结算", acceptanceRules: ["到结算页"], accept: (o) => o.activity === "done" },
    ],
  });

  test("执行模式的用户任务、在续做窗口内：从最后一个已验收的子目标之后续做", async () => {
    executionRunWithFirstAccepted("r3");
    const phone = new Phone();
    clock = T0 + 60_000;
    const planner: Planner = { next: async () => ({ kind: "act", action: { primitive: "act.tap", channel: "L1", args: {}, target: { text: "结算" }, targetKey: null, inverse: null } }) };
    const d = recoveryDeps(phone);
    const loop: LoopDeps = { writer, gateway: d.gateway, rulebook: new RuleBook(), pending: d.pending, observer: phone, planner, notifier: { leak: async () => true }, now: () => clock, newId: () => "pa", autonomy: null, socialQuotaRemaining: 0 };
    const res = await recoverRun(d, ACC, "r3", { task: task("r3"), loop });
    assert.equal(res!.outcome, "resumed");
    assert.equal(res!.resumed!.outcome, "success");
    const events = readRun(root, ACC, "r3").events;
    assert.ok(events.some((e) => e.type === "RunResumed"));
    const started = events.filter((e) => e.type === "SubgoalStarted").map((e) => (e.type === "SubgoalStarted" ? e.payload.subgoal_id : ""));
    assert.deepEqual(started, ["s", "pay", "pay#r1"], "已验收的 s 不重做；中断的 pay 换新 ID 重新开始");
  });

  test("中断后从本次手机任务的控件树恢复首见清单，屏幕换页后仍只补缺项", async () => {
    const runId = "ranked";
    const app = "com.xingin.xhs";
    const goal = "读取前两篇笔记的标题、作者和点赞数";
    const rec = RunRecorder.start(writer, {
      type:"RunStarted",run_id:runId,scope:ACC,device_id:"dev-1",source:"execution",causation_id:null,subgoal_id:null,
      payload:{trigger:"user",task_template:null,task_text:goal,target_app:app,mode:"execution",playbook_id:null,pending_action_id:null},
    });
    rec.record({type:"SubgoalStarted",source:"execution",causation_id:null,subgoal_id:"s",payload:{subgoal_id:"s",description:goal,acceptance_rules:[]}});
    const tree = rec.putBlob(new TextEncoder().encode('<hierarchy><node text="搜索" bounds="[0,0][100,50]"/><node content-desc="笔记 山 来自甲 10" bounds="[0,100][500,900]"/></hierarchy>'),"xml");
    const prior = rec.record({type:"ObservationTaken",source:"execution",causation_id:null,subgoal_id:"s",payload:{frame:null,frame_source:"adb",frame_age_ms:0,tree,tree_frame_skew_ms:null,package:app,activity:"SearchResultActivity",fingerprint:null,node_id:null,temp_page_id:null,screen_visible:true,screen:{width:1080,height:2400}}});
    const phone = new Phone();
    const d = recoveryDeps(phone);
    const observer = { observe: async (): Promise<Observation> => ({
      ...await phone.observe(),package:app,activity:"SearchResultActivity",
      rankedScreen:{kind:"笔记",rows:[{title:"水",author:"乙",likes:"2万"}]},
    }) };
    const planner: Planner = {next: async view => {
      assert.equal(view.ranked?.evidence,"1. 山 · 甲 · 10\n2. 水 · 乙 · 2万");
      assert.equal(view.ranked?.sources[0]?.title,prior.seq);
      return {kind:"claim_done",evidence:view.ranked!.evidence!};
    }};
    const loop: LoopDeps = { writer, gateway:d.gateway, rulebook:new RuleBook(), pending:d.pending, observer, planner,
      notifier:{leak:async()=>true}, now:()=>clock, newId:()=>"pa", autonomy:null,socialQuotaRemaining:0 };
    const interrupted = {...task(runId),targetApp:app,taskText:goal,subgoals:[{id:"s",description:goal,acceptanceRules:[],plannerMayAccept:true,accept:()=>false}]};
    const result = await recoverRun(d,ACC,runId,{task:interrupted,loop});
    assert.equal(result?.resumed?.outcome,"success");
    assert.deepEqual(phone.calls,[]);
  });

  test("超出续做窗口：结束并告知已完成的子目标", async () => {
    executionRunWithFirstAccepted("r4");
    clock = later();
    const res = await recoverRun(recoveryDeps(new Phone()), ACC, "r4");
    assert.equal(res!.outcome, "ended_notify");
    assert.deepEqual(res!.acceptedSubgoals, ["s"]);
  });

  test("可以续做但没给任务定义：按结束并告知处理", async () => {
    executionRunWithFirstAccepted("r5");
    clock = T0 + 60_000;
    const res = await recoverRun(recoveryDeps(new Phone()), ACC, "r5");
    assert.equal(res!.outcome, "ended_notify");
    assert.equal(types("r5").at(-1), "RunFinished");
  });

  test("提交任务中断：待确认动作退回待确认（原因 interrupted），运行结束", async () => {
    const input: GuardInput = { primitive: "act.tap", channel: "L1", args: {}, target: { text: "发送" }, app: "com.xingin.xhs", activity: null, pageTexts: [], pageKind: "chat", inputFocused: false, targetKey: "dm:friend-1" };
    const ctx = { mode: "execution", stopAtCommit: false, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 5 } as const;
    const decision = decide(classify(input, new RuleBook().rulesFor(input.app), new PrimitiveManifest()), input, ctx);
    const pa = PendingAction.create({ id: "pa-9", decision, input, scope: ACC, runId: "orig", causationEventId: "01REQ", intent: { content: "周末去露营吗", target: "dm:friend-1", location: "xhs/聊天" }, hostReplay: null, now: T0 });
    pa.confirm({ by: "user", at: new Date(T0).toISOString() }, pa.intentHash, T0 + 1000);
    const d = recoveryDeps(new Phone());
    d.pending.save(pa);
    RunRecorder.start(writer, {
      type: "RunStarted",
      run_id: "r7",
      scope: ACC,
      device_id: "dev-1",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { trigger: "submission", task_template: null, task_text: "提交", mode: "execution", playbook_id: null, pending_action_id: "pa-9" },
    });
    clock = T0 + 60_000;
    const res = await recoverRun(d, ACC, "r7");
    assert.equal(res!.outcome, "returned_pending");
    assert.equal(d.pending.get("pa-9")!.status, "pending");
    assert.equal(d.pending.get("pa-9")!.returnReason, "interrupted");
    assert.equal(types("r7").at(-1), "RunFinished");
  });

  test("已结束的运行不处理", async () => {
    const r = start("r6");
    r.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null, payload: { outcome: "fail", self_reported: "unknown", steps: 2, cost: 0, prelim_failure_tag: null } });
    assert.equal(await recoverRun(recoveryDeps(new Phone()), ACC, "r6"), null);
  });
});

describe("逆操作“返回”= 回到原页面", () => {
  /** 一个有键盘、可能不响应返回键的 app。 */
  class NavPhone implements Observer, Executor {
    page = "search";
    keyboard = true;
    backWorks = true;
    calls: string[] = [];
    async observe(): Promise<Observation> {
      return { package: "com.example", activity: this.page, fingerprint: `fp-${this.page}`, texts: [this.page], inputFocused: this.keyboard, composerText: null, pageKind: null };
    }
    async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
      this.calls.push(primitive + (target?.text ? `:${target.text}` : ""));
      if (primitive === "act.back") {
        if (this.keyboard) this.keyboard = false;
        else if (this.backWorks) this.page = "home";
      } else if (primitive === "act.launch" && args["clear_task"]) {
        this.page = "home";
        this.keyboard = false;
      } else if (primitive === "act.tap" && target?.text === "搜索" && this.page === "home") this.page = "search";
      return { ok: true, error: null };
    }
  }

  /** 首页上点“搜索”（逆操作：返回），然后中断。 */
  function searchFromHome(runId: string): void {
    const r = start(runId);
    r.record({ type: "ObservationTaken", source: "execution", causation_id: null, subgoal_id: "s", payload: { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: "com.example", activity: "home", fingerprint: "fp-home", node_id: null, temp_page_id: null, screen_visible: true } });
    const req = r.record({ type: "ActionRequested", source: "execution", causation_id: null, subgoal_id: "s", payload: { primitive: "act.tap", channel: "L1", args: {}, target: { text: "搜索" }, via_skill: null, inverse: { primitive: "act.back", args: {} } } });
    r.record({ type: "GuardDecided", source: "governance", causation_id: req.event_id, subgoal_id: "s", payload: { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false } });
    r.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: "s", payload: { ok: true, error: null, screen_changed: true, duration_ms: 1 } });
  }

  function navDeps(phone: NavPhone, path: boolean) {
    const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone);
    return {
      root,
      writer,
      gateway,
      observer: phone,
      pending: new InMemoryPendingActions(),
      now: () => clock,
      navigation: { deepLinkFor: () => null, pathFromHome: (fp: string) => (path && fp === "fp-home" ? [] : null) },
    };
  }

  test("键盘先吃掉一次返回：继续按，直到回到原页面（真机发现）", async () => {
    searchFromHome("n1");
    const phone = new NavPhone();
    clock = later();
    const res = await recoverRun(navDeps(phone, false), ACC, "n1");
    assert.deepEqual(res!.compensationFailed, []);
    assert.deepEqual(phone.calls, ["act.back", "act.back"]);
    assert.equal(phone.page, "home");
  });

  test("返回键不管用：清任务栈重启 app，按路径走回原页面", async () => {
    searchFromHome("n2");
    const phone = new NavPhone();
    phone.backWorks = false;
    clock = later();
    const res = await recoverRun(navDeps(phone, true), ACC, "n2");
    assert.deepEqual(res!.compensationFailed, []);
    assert.deepEqual(phone.calls, ["act.back", "act.back", "act.back", "act.launch"]);
    assert.equal(phone.page, "home");
  });

  test("返回不管用、也没有路径知识：如实记为失败，交给人检查", async () => {
    searchFromHome("n3");
    const phone = new NavPhone();
    phone.backWorks = false;
    clock = later();
    const res = await recoverRun(navDeps(phone, false), ACC, "n3");
    assert.equal(res!.compensationFailed.length, 1);
    const ce = readRun(root, ACC, "n3").events.find((e) => e.type === "CompensationExecuted");
    assert.ok(ce && ce.type === "CompensationExecuted");
    assert.match(ce.payload.error!, /没能回到动作之前的页面.*没有可用的路径知识/);
  });
});
