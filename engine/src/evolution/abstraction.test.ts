import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { navigationFrom } from "../execution/knowledge-adapters.ts";
import { runTask, type Observation, type Observer, type PlannedAction, type Planner, type TaskSpec } from "../execution/loop.ts";
import { PrimitiveManifest, RuleBook } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { GuardService } from "../governance/guard.ts";
import { TrajectoryPendingActions } from "../governance/pending-action.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import type { Scope, TargetElement } from "../trajectory/events.ts";
import { TrajectoryWriter } from "../trajectory/writer.ts";
import { assistanceOf, environmentIssues, extractTransitions, PARAM, provenanceFor, toPlaybook } from "./abstraction.ts";
import { readRun } from "../trajectory/writer.ts";
import { abstractAll, ProcessedLedger, resolveOrCreateNode } from "./evolver.ts";
import { recordReuseOutcome } from "./reuse-feedback.ts";

const ACC_A: Scope = { kind: "account", account_id: "acc-a" };
const ACC_B: Scope = { kind: "account", account_id: "acc-b" };
const APP = "com.sankuai.meituan";

/** 桌面 → 美团首页 → 美食 → 奶茶店；首页 → 超市。奶茶店有搜索框。 */
class Phone implements Observer, Executor {
  page = "launcher";
  composer = "";
  readonly links: Record<string, Record<string, string>> = { home: { 美食: "food", 超市: "market" }, food: { 奶茶店: "tea-shop" }, "tea-shop": { 搜索: "search" } };
  async observe(): Promise<Observation> {
    const pkg = this.page === "launcher" ? "com.android.launcher" : APP;
    return { package: pkg, activity: `${pkg}.${this.page}`, fingerprint: `fp-${this.page}`, texts: [this.page, this.composer].filter(Boolean), inputFocused: this.page === "search", composerText: this.page === "search" ? this.composer : null, pageKind: null };
  }
  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
    if (primitive === "act.launch") this.page = "home";
    else if (primitive === "act.back") this.page = ({ market: "home", food: "home", "tea-shop": "food", search: "tea-shop" } as Record<string, string>)[this.page] ?? this.page;
    else if (primitive === "act.input") this.composer = String(args["text"]);
    else if (primitive === "act.tap") {
      const next = this.links[this.page]?.[target?.text ?? ""];
      if (!next) return { ok: false, error: "点不到" };
      this.page = next;
    } else return { ok: false, error: "?" };
    return { ok: true, error: null };
  }
}

const tap = (text: string): PlannedAction => ({ primitive: "act.tap", channel: "L1", args: {}, target: { text }, targetKey: null, inverse: null });

/** 学习模式：第一次走进超市（失败），第二次走美食 → 奶茶店（成功）。 */
const learner: Planner = {
  async next(v) {
    const p = v.observation.fingerprint;
    if (v.subgoal.id === "open") return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { package: APP }, target: null, targetKey: null, inverse: null } };
    if (v.subgoal.id === "find") {
      if (v.attempt === 1) return p === "fp-home" ? { kind: "act", action: tap("超市") } : { kind: "subgoal_failed", reason: "这里没有奶茶" };
      if (p === "fp-market") return { kind: "act", action: { primitive: "act.back", channel: "L0", args: {}, target: null, targetKey: null, inverse: null } };
      if (p === "fp-home") return { kind: "act", action: tap("美食") };
      if (p === "fp-food") return { kind: "act", action: tap("奶茶店") };
    }
    if (v.subgoal.id === "search") {
      if (p === "fp-tea-shop") return { kind: "act", action: tap("搜索") };
      return { kind: "act", action: { primitive: "act.input", channel: "L0", args: { text: "珍珠奶茶" }, target: null, targetKey: null, inverse: null } };
    }
    return { kind: "give_up", reason: "?" };
  },
};

let root: string;
let clock: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "evo-"));
  clock = Date.UTC(2026, 11, 8, 10, 0, 0);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const traj = () => join(root, "trajectory");
const kdir = () => join(root, "knowledge");

async function learnRun(runId: string, scope: Scope, planner: Planner = learner, subgoals = ["open", "find"], phone: Phone = new Phone()) {
  const writer = new TrajectoryWriter({ root: traj(), now: () => clock++, fsync: false });
  const all: Record<string, TaskSpec["subgoals"][number]> = {
    open: { id: "open", description: "打开美团", acceptanceRules: ["在首页"], accept: (o) => o.fingerprint === "fp-home" },
    find: { id: "find", description: "进入奶茶店", acceptanceRules: ["在奶茶店"], accept: (o) => o.fingerprint === "fp-tea-shop" },
    search: { id: "search", description: "搜索“珍珠奶茶”", acceptanceRules: ["输入了关键词"], accept: (o) => o.composerText === "珍珠奶茶" },
  };
  return runTask(
    {
      writer,
      gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
      rulebook: new RuleBook(),
      pending: TrajectoryPendingActions.load(traj(), writer),
      observer: phone,
      planner,
      notifier: { leak: async () => true },
      now: () => clock,
      newId: () => "pa",
      autonomy: null,
      socialQuotaRemaining: 0,
      maxStepsPerAttempt: 5,
    },
    { runId, scope, deviceId: "dev-1", trigger: "user", mode: "learning", taskText: "在美团找奶茶店，搜索“珍珠奶茶”", subgoals: subgoals.map((s) => all[s]!) },
  );
}

const PASS: NonNullable<Parameters<typeof abstractAll>[0]["review"]> = { review: async () => ({ pass: true, reason: "截图显示已完成" }) };

/** 默认带一个“同意”的模型复核；传 null 表示没有模型复核。 */
async function evolve(review: Parameters<typeof abstractAll>[0]["review"] | null = PASS) {
  return abstractAll({ trajectoryRoot: traj(), store: KnowledgeStore.open(kdir()), ledger: ProcessedLedger.open(join(root, "evolution", "processed.json")), now: clock, ...(review ? { review } : {}) });
}

describe("抽象入库", () => {
  test("成功运行抽成页面图：成功记录只给通过验收的路径；走错的那一下作为弯路入库并打负向标注；经 launch 到达的页面为首页", async () => {
    assert.equal((await learnRun("r1", ACC_A)).outcome, "success");
    const [rep] = await evolve();
    assert.equal(rep!.judgment.admit, true);
    assert.deepEqual(rep!.judgment.model, { pass: true, reason: "截图显示已完成" });

    const g = KnowledgeStore.open(kdir()).graph(APP)!;
    const home = g.matchNode("fp-home")!;
    assert.equal(home.isHome, true);
    assert.ok(g.matchNode("fp-food") && g.matchNode("fp-tea-shop"));
    const wrong = g.outgoing(home.id).find((e) => e.action.target?.text === "超市")!;
    assert.ok(wrong, "走错的那一下（首页 → 超市）作为真实转移入库");
    assert.equal(wrong.outcomes.length, 0, "没有成功记录");
    const intent = "在美团找奶茶店，搜索“{参数}”";
    assert.deepEqual(wrong.negatives.map((m) => m.intent), [intent], "标注它对这类任务是弯路");
    assert.deepEqual(rep!.negatives?.map((n) => [n.label, n.why]), [["超市", "detour"]]);
    const good = g.outgoing(home.id).find((e) => e.action.target?.text === "美食")!;
    assert.ok(g.edgePriority(wrong.id, intent, clock) < g.edgePriority(good.id, intent, clock));
    assert.equal(g.matchNode("fp-launcher"), null, "别的 app 的页面不进本 app 的页面图");
    const steps = g.pathFromHome(g.matchNode("fp-tea-shop")!.id)!.map((e) => e.action.target?.text);
    assert.deepEqual(steps, ["美食", "奶茶店"]);
    const log = readFileSync(join(kdir(), "admissions.jsonl"), "utf8");
    assert.match(log, /"judged":"dual_judge"/);
  });

  test("没有模型复核：规则通过也不入库，且不记为已处理，配置好复核后还能再裁判", async () => {
    await learnRun("r1", ACC_A);
    const [rep] = await evolve(null);
    assert.equal(rep!.judgment.admit, false);
    assert.equal(rep!.awaitingReview, true);
    assert.equal(KnowledgeStore.open(kdir()).graph(APP), undefined);
    const [again] = await evolve();
    assert.equal(again!.judgment.admit, true);
  });

  test("模型复核没做成（调用失败）：不算不通过，留待下次复核", async () => {
    await learnRun("r1", ACC_A);
    const [rep] = await evolve({ review: async () => ({ pass: false, reason: "403", unavailable: true }) });
    assert.equal(rep!.awaitingReview, true);
    assert.equal(rep!.judgment.model, null);
    const [again] = await evolve();
    assert.equal(again!.judgment.admit, true);
  });

  test("裁判记录同时保存规则结论与模型结论", async () => {
    await learnRun("r1", ACC_A);
    await evolve({ review: async () => ({ pass: true, reason: "ok" }) });
    const entry = ProcessedLedger.open(join(root, "evolution", "processed.json")).get("r1");
    assert.deepEqual(entry?.model, { pass: true, reason: "ok" });
    assert.equal(entry?.rule?.pass, true);
    assert.equal(entry?.disagreement, false);
  });

  test("学到的路径可以直接用于导航回退", async () => {
    await learnRun("r1", ACC_A);
    await evolve();
    const nav = navigationFrom(KnowledgeStore.open(kdir()));
    assert.deepEqual(nav.pathFromHome("fp-tea-shop")?.map((a) => a.target?.text), ["美食", "奶茶店"]);
  });

  test("同一次运行只处理一次；不同账号的运行汇入同一张全局页面图，成功次数累计", async () => {
    await learnRun("r1", ACC_A);
    await evolve();
    assert.deepEqual(await evolve(), [], "已处理过的运行不再处理");
    await learnRun("r2", ACC_B);
    const reps = await evolve();
    assert.deepEqual(reps.map((r) => r.runId), ["r2"]);
    const g = KnowledgeStore.open(kdir()).graph(APP)!;
    const e = g.outgoing(g.matchNode("fp-home")!.id).find((x) => x.action.target?.text === "美食")!;
    assert.equal(e.outcomes.filter((o) => o.success).length, 2);
  });

  test("输入的文字参数化；含本次对象值的目标不入库", async () => {
    await learnRun("r3", ACC_A, learner, ["open", "find", "search"]);
    const [rep] = await evolve();
    assert.equal(rep!.judgment.admit, true);
    const snapshot = readFileSync(join(kdir(), `${APP}.graph.json`), "utf8");
    assert.ok(!snapshot.includes("珍珠奶茶"), "对象值不能进入全局知识");
    const g = KnowledgeStore.open(kdir()).graph(APP)!;
    const toSearch = g.outgoing(g.matchNode("fp-tea-shop")!.id)[0]!;
    assert.equal(toSearch.action.target?.text, "搜索");
    assert.ok(g.toSnapshot().edges.every((x) => x.from !== x.to), "同一页面内的动作（输入）不成为边");
  });

  test("失败的运行不入库", async () => {
    const stuck: Planner = { next: async () => ({ kind: "give_up", reason: "不会" }) };
    assert.equal((await learnRun("r4", ACC_A, stuck)).outcome, "fail");
    const [rep] = await evolve();
    assert.equal(rep!.judgment.admit, false);
    assert.equal(KnowledgeStore.open(kdir()).graph(APP), undefined);
  });

  test("模型复核不同意：记为裁判分歧，不入库；同意时来源记为 dual_judge", async () => {
    await learnRun("r5", ACC_A);
    const [rep] = await evolve({ review: async () => ({ pass: false, reason: "像是碰巧成功" }) });
    assert.equal(rep!.judgment.admit, false);
    assert.equal(rep!.judgment.disagreement, true);
    assert.equal(KnowledgeStore.open(kdir()).graph(APP), undefined);

    await learnRun("r6", ACC_A);
    await evolve({ review: async () => ({ pass: true, reason: "ok" }) });
    assert.match(readFileSync(join(kdir(), "admissions.jsonl"), "utf8"), /"judged":"dual_judge"/);
  });
});

describe("参数化", () => {
  test("改变了页面的输入动作，文字被替换为参数占位", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload, ...extra }) as never;
    const obs = (seq: number, fp: string) => ev(seq, "ObservationTaken", { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: fp, fingerprint: fp, node_id: null, temp_page_id: null, screen_visible: true });
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "搜索“珍珠奶茶”", mode: "learning", playbook_id: null, pending_action_id: null }, { subgoal_id: null }),
      ev(2, "SubgoalStarted", { subgoal_id: "s", description: "", acceptance_rules: [] }),
      obs(3, "fp-a"),
      ev(4, "ActionRequested", { primitive: "act.input", channel: "L0", args: { text: "珍珠奶茶" }, target: null, via_skill: null, inverse: null }),
      ev(5, "GuardDecided", { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false }, { causation_id: "e4" }),
      ev(6, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 1 }, { causation_id: "e4" }),
      obs(7, "fp-suggest"),
      ev(8, "SubgoalAccepted", { subgoal_id: "s", rule_results: {} }),
    ];
    const ex = extractTransitions(events);
    assert.equal(ex.transitions.length, 1);
    assert.deepEqual(ex.transitions[0]!.action.args, { text: PARAM });
    assert.ok(!JSON.stringify(ex.transitions).includes("珍珠奶茶"));
  });

  test("点击目标的文字含数字（计数、时间）：不学成边（真机：“评论 133”）", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload, ...extra }) as never;
    const obs = (seq: number, fp: string) => ev(seq, "ObservationTaken", { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: fp, fingerprint: fp, node_id: null, temp_page_id: null, screen_visible: true });
    const tap = (seq: number, target: Record<string, unknown>) => [
      ev(seq, "ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target, via_skill: null, inverse: null }),
      ev(seq + 1, "GuardDecided", { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false }, { causation_id: `e${seq}` }),
      ev(seq + 2, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 1 }, { causation_id: `e${seq}` }),
    ];
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "看评论", mode: "learning", playbook_id: null, pending_action_id: null }, { subgoal_id: null }),
      ev(2, "SubgoalStarted", { subgoal_id: "s", description: "", acceptance_rules: [] }),
      obs(3, "fp-note"),
      ...tap(4, { content_desc: "评论 133" }),
      obs(7, "fp-comments"),
      ...tap(8, { text: "返回" }),
      obs(11, "fp-note2"),
      ev(12, "SubgoalAccepted", { subgoal_id: "s", rule_results: {} }),
    ];
    const ex = extractTransitions(events);
    assert.deepEqual(ex.transitions.map((t) => t.action.target), [{ text: "返回" }]);
    assert.match(ex.dropped[0]!.reason, /数字/);
  });
});

describe("抽象入库时合并同一类页面", () => {
  test("同一 activity、骨架相似的两个指纹归到一个节点；状态之间的切换不成为边", async () => {
    const { toChange } = await import("./abstraction.ts");
    const sk = Array.from({ length: 30 }, (_, i) => i);
    const near = [...sk.slice(0, 29), 999];
    const far = Array.from({ length: 30 }, (_, i) => 500 + i);
    const t = (from: string, fs: number[], to: string, ts: number[], act: string, text: string) => ({
      app: APP, fromFingerprint: from, fromActivity: act, fromSketch: fs, toFingerprint: to, toActivity: act, toSketch: ts,
      action: { primitive: "act.tap", args: {}, target: { text } }, subgoal: "s",
    });
    const change = toChange(APP, undefined, [t("fp-1", sk, "fp-2", near, "Search", "历史记录"), t("fp-2", near, "fp-3", far, "Search", "搜索")], 0.7);
    assert.equal(change.nodes!.length, 2);
    const merged = change.nodes!.find((n) => n.fingerprints.includes("fp-1"))!;
    assert.deepEqual([...merged.fingerprints].sort(), ["fp-1", "fp-2"]);
    assert.equal(change.edges!.length, 1, "fp-1 → fp-2 是同一节点内的状态切换，不成为边");
  });
});

describe("识别首页", () => {
  test("经 act.launch 到达一个已知页面、而页面图还没有首页：把它标为首页", async () => {
    const { toChange } = await import("./abstraction.ts");
    const { PageGraph } = await import("../knowledge/page-graph.ts");
    const g = new PageGraph(APP);
    g.addNode({ id: "idx", name: "Index", kind: null, fingerprints: ["fp-idx"], deepLink: null, isHome: false, lastVerifiedVersion: null, invalid: false, annotations: [] });
    const change = toChange(APP, g, [
      { app: APP, fromFingerprint: null, fromActivity: "launcher", toFingerprint: "fp-idx", toActivity: "Index", action: { primitive: "act.launch", args: { package: APP }, target: null }, subgoal: "open" },
    ]);
    assert.deepEqual(change.nodeUpdates, [{ nodeId: "idx", patch: { isHome: true } }]);
    g.updateNode("idx", { isHome: true });
    assert.deepEqual(toChange(APP, g, []).nodeUpdates, [], "已有首页时不再标");
  });
});

describe("人工协助与知识来源（19.3）", () => {
  const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
    ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload }) as never;
  const req = (seq: number, kind: string) => ev(seq, "AssistanceRequested", { kind, what: "w", why: "y", completion_condition: "c", timeout_s: 60, notify_targets: [] });
  const res = (seq: number, outcome: string) => ev(seq, "AssistanceResolved", { outcome, detected_by: "user" });

  test("分开统计安全或环境关口与人工示范；没完成的协助不算", () => {
    assert.deepEqual(assistanceOf([req(1, "security"), res(2, "completed"), req(3, "knowledge"), res(4, "completed"), req(5, "knowledge"), res(6, "timeout")]), { security: 1, knowledge: 1 });
  });

  test("业务澄清（clarify）不计入协助统计：它既不是关口也不是示范", () => {
    assert.deepEqual(assistanceOf([req(1, "clarify"), res(2, "completed")]), { security: 0, knowledge: 0 });
  });

  test("有人工示范：知识来源标为 demonstration；只处理过关口：仍是 exploration", () => {
    const j = (knowledge: number, security: number) => ({ runId: "r", rule: { pass: true, reasons: [] }, model: { pass: true, reason: "" }, selfReported: [], assistance: { knowledge, security }, admit: true, disagreement: false });
    assert.equal(provenanceFor(j(1, 0)).source, "demonstration");
    assert.equal(provenanceFor(j(0, 2)).source, "exploration");
    assert.equal(provenanceFor(j(0, 0)).judged, "dual_judge");
    assert.equal(provenanceFor({ ...j(0, 0), fromDemonstration: true }).source, "demonstration", "示范复跑的运行也标为人工示范");
  });
});

describe("playbook：抽象与按经验执行", () => {
  test("成功运行抽成 playbook：剪掉走错的弯路，输入参数化；同样的运行再来只记结果", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    const [rep] = await evolve();
    assert.ok(rep!.playbook && "created" in rep!.playbook && rep!.playbook.created, JSON.stringify(rep!.playbook));
    const pb = KnowledgeStore.open(kdir()).playbook((rep!.playbook as { id: string }).id)!;
    assert.equal(pb.template, "在美团找奶茶店，搜索“{参数}”");
    assert.deepEqual(pb.steps.map((x) => x.action.target?.text ?? x.action.primitive), ["美食", "奶茶店", "搜索", "act.input"], "首页 → 超市 → 返回 这段弯路被剪掉");
    assert.equal(pb.steps[3]!.action.args["text"], PARAM);
    assert.ok(!JSON.stringify(pb).includes("珍珠奶茶"));

    await learnRun("p2", ACC_A, learner, ["open", "find", "search"]);
    const [rep2] = await evolve();
    assert.deepEqual(rep2!.playbook, { id: pb.id, created: false, success: true });
    assert.equal(KnowledgeStore.open(kdir()).playbook(pb.id)!.outcomes.length, 2);
  });

  test("动作序列相同但节点 ID 不同：视为同一个 playbook，不新建（真机：相似节点导致重复）", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    const [rep] = await evolve();
    const first = KnowledgeStore.open(kdir()).playbook((rep!.playbook as { id: string }).id)!;
    // 换个 ID 存一份同样的做法，再删掉原来那份的影响：直接把新运行对到“动作相同”的已有 playbook 上
    const store = KnowledgeStore.open(kdir());
    store.admit({ app: APP, playbooks: [{ id: "pb-manual", app: APP, template: first.template, steps: first.steps }] }, { source: "exploration", runId: null, judged: "dual_judge" }, clock);
    const { readFileSync: rf, writeFileSync: wf } = await import("node:fs");
    const pf = join(kdir(), "playbooks.json");
    wf(pf, JSON.stringify((JSON.parse(rf(pf, "utf8")) as { id: string }[]).filter((x) => x.id === "pb-manual")));
    await learnRun("p2", ACC_A, learner, ["open", "find", "search"]);
    const [rep2] = await evolve();
    assert.deepEqual(rep2!.playbook, { id: "pb-manual", created: false, success: true });
  });

  async function followRun(runId: string, phone: Phone, inner: Planner) {
    const store = KnowledgeStore.open(kdir());
    const { PlaybookPlanner } = await import("../execution/playbook-planner.ts");
    const { templateOf } = await import("../knowledge/playbook.ts");
    const text = "在美团找奶茶店，搜索“椰子水”";
    const hit = store.findPlaybooks(templateOf(text).template, clock)[0]!;
    const follower = new PlaybookPlanner({ playbook: hit.playbook, params: templateOf(text).params, inner, pages: store, applies: (id) => !id.startsWith("open") });
    const writer = new TrajectoryWriter({ root: traj(), now: () => clock++, fsync: false });
    const r = await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(traj(), writer),
        observer: phone,
        planner: follower,
        notifier: { leak: async () => true },
        now: () => clock,
        newId: () => "pa",
        autonomy: null,
        socialQuotaRemaining: 0,
        maxStepsPerAttempt: 6,
        pages: store,
      },
      {
        runId,
        scope: ACC_A,
        deviceId: "dev-1",
        trigger: "user",
        mode: "execution",
        taskText: text,
        playbookId: hit.playbook.id,
        subgoals: [
          { id: "open", description: "打开美团", acceptanceRules: ["在首页"], accept: (o) => o.fingerprint === "fp-home" },
          { id: "task", description: text, acceptanceRules: ["输入了关键词"], accept: (o) => o.composerText === "椰子水" },
        ],
      },
    );
    return { r, follower };
  }

  const launchOnly = (calls: string[]): Planner => ({
    async next(v) {
      calls.push(`${v.subgoal.id}${v.feedback ? `｜${v.feedback}` : ""}`);
      if (v.subgoal.id === "open") return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { package: APP }, target: null, targetKey: null, inverse: null } };
      return { kind: "give_up", reason: "模型接手" };
    },
  });

  test("按 playbook 执行：换一个参数，全部步骤直接执行，任务子目标不调用内层规划方", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    const calls: string[] = [];
    const { r, follower } = await followRun("f1", new Phone(), launchOnly(calls));
    assert.equal(r.outcome, "success");
    assert.equal(follower.replayed, 4);
    assert.equal(follower.deviation, null);
    assert.deepEqual(calls, ["open"], "只有打开 app 用了内层规划方");
    const started = readRun(traj(), ACC_A, "f1").events[0]!;
    assert.ok(started.type === "RunStarted" && started.payload.playbook_id !== null);
  });

  test("照着 playbook 做，因环境问题（输入法）失败：不算在 playbook 头上；做法问题导致的失败照常记", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    class ImeBroken extends Phone {
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.input") return { ok: false, error: "当前输入法不是 ADBKeyBoard", gate: { id: "input_method", what: "切输入法", why: "w", completionCondition: "c" } };
        return super.execute(primitive, args, target);
      }
    }
    const { r } = await followRun("env1", new ImeBroken(), launchOnly([]));
    assert.equal(r.outcome, "fail");
    const [rep] = await evolve();
    assert.ok(rep!.playbook && "skipped" in rep!.playbook, JSON.stringify(rep!.playbook));
    const id = (rep!.playbook as { id: string }).id;
    assert.equal(KnowledgeStore.open(kdir()).playbook(id)!.outcomes.filter((o) => !o.success).length, 0);

    // 对照：页面走偏（app 改版）导致的失败照常记一次
    const changed = new Phone();
    changed.links["home"]!["美食"] = "market";
    await followRun("env2", changed, launchOnly([]));
    const [rep2] = await evolve();
    assert.deepEqual(rep2!.playbook, { id, created: false, success: false });
  });

  test("有环境问题的成功运行：不新建 playbook（路线被环境扭曲过）", async () => {
    let failedOnce = false;
    class Flaky extends Phone {
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.input" && !failedOnce) {
          failedOnce = true;
          return { ok: false, error: "当前输入法不是 ADBKeyBoard", gate: { id: "input_method", what: "w", why: "y", completionCondition: "c" } };
        }
        return super.execute(primitive, args, target);
      }
    }
    const r = await learnRun("flaky", ACC_A, learner, ["open", "find", "search"], new Flaky());
    assert.equal(r.outcome, "success");
    const [rep] = await evolve();
    assert.equal(rep!.judgment.admit, true);
    assert.ok(rep!.playbook && "reason" in rep!.playbook && /环境问题/.test(rep!.playbook.reason), JSON.stringify(rep!.playbook));
  });

  test("最后一步执行失败也算走偏，交接时如实说明（真机发现：曾误报“没有走偏”）", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    class InputFails extends Phone {
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.input") return { ok: false, error: "找不到输入框" };
        return super.execute(primitive, args, target);
      }
    }
    const calls: string[] = [];
    const { follower } = await followRun("last1", new InputFails(), launchOnly(calls));
    assert.deepEqual(follower.deviation, { step: 4, reason: "第 4 步执行失败：找不到输入框" });
    assert.match(calls[1]!, /执行到第 4 步时走偏/);
  });

  test("照着 playbook 做时某一步执行失败（不是环境问题）：在那一步的边上打负向标注", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    class FoodBroken extends Phone {
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.tap" && target?.text === "美食") return { ok: false, error: "找不到目标控件" };
        return super.execute(primitive, args, target);
      }
    }
    await followRun("pf1", new FoodBroken(), launchOnly([]));
    const [rep] = await evolve();
    assert.deepEqual(rep!.negatives?.map((n) => [n.label, n.why]), [["美食", "playbook_step_failed"]]);
  });

  test("环境问题的识别：环境关口、安全类协助、旧轨迹里的输入法报错", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
      ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload }) as never;
    assert.deepEqual(environmentIssues([ev(1, "ActionExecuted", { ok: false, error: "x", screen_changed: false, duration_ms: 1, gate_id: "input_method" })]), ["环境关口 input_method"]);
    assert.deepEqual(environmentIssues([ev(1, "ActionExecuted", { ok: false, error: "当前输入法不是 ADBKeyBoard（是 Gboard）", screen_changed: false, duration_ms: 1 })]), ["环境关口 input_method"]);
    assert.deepEqual(environmentIssues([ev(1, "AssistanceRequested", { kind: "security", what: "w", why: "y", completion_condition: "c", timeout_s: 1, notify_targets: [] })]), ["安全或环境关口的人工协助"]);
    assert.deepEqual(environmentIssues([ev(1, "ActionExecuted", { ok: false, error: "找不到目标控件", screen_changed: false, duration_ms: 1 })]), []);
  });

  test("走偏（页面不是这一步的起点）：交给内层规划方，并说明走到了哪里", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    const phone = new Phone();
    phone.links["home"]!["美食"] = "market"; // app 改版：美食入口变了
    const calls: string[] = [];
    const { r, follower } = await followRun("f2", phone, launchOnly(calls));
    assert.equal(r.outcome, "fail");
    assert.equal(follower.deviation?.step, 2);
    assert.match(calls[1]!, /执行到第 2 步时走偏/);
  });

  test("执行模式已回写过同一次运行：离线入库不再重复记一次结果", async () => {
    await learnRun("p1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    const store = KnowledgeStore.open(kdir());
    const id = store.findPlaybooks("在美团找奶茶店，搜索“{参数}”", clock)[0]!.playbook.id;
    const before = store.playbook(id)!.outcomes.length;
    const { r } = await followRun("f1", new Phone(), launchOnly([]));
    assert.equal(r.outcome, "success");
    const fb = recordReuseOutcome({ store, events: readRun(traj(), ACC_A, "f1").events, runId: "f1", now: clock });
    assert.equal(fb.recorded, "success", fb.reason);
    assert.equal(KnowledgeStore.open(kdir()).playbook(id)!.outcomes.length, before + 1);
    const graph = KnowledgeStore.open(kdir()).graph(APP)!.toSnapshot();
    const [rep] = await evolve({review:async()=>{throw Error("重复复核");}});
    assert.deepEqual(KnowledgeStore.open(kdir()).graph(APP)!.toSnapshot(),graph);
    assert.equal(ProcessedLedger.open(join(root, "evolution", "processed.json")).get("f1")?.source,"reuse");
    assert.equal(rep!.runId, "f1");
    assert.equal(KnowledgeStore.open(kdir()).playbook(id)!.outcomes.length, before + 1, "同一次运行只记一次");
  });
});

describe("playbook 截止到第一个学不成的动作", () => {
  test("中间出现只能按坐标点的动作：只保留它之前的步骤（真机：点开第一条笔记）", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
      ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload }) as never;
    const t = (order: number, from: string, to: string, text: string) => ({ app: APP, fromFingerprint: from, fromActivity: from, toFingerprint: to, toActivity: to, action: { primitive: "act.tap", args: {}, target: { text } }, subgoal: "s", order });
    const events = [ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "搜索“奶茶”看第一条", mode: "learning", playbook_id: null, pending_action_id: null })];
    const ex = {
      transitions: [t(2, "fp-home", "fp-search", "搜索"), t(5, "fp-search", "fp-results", "搜索"), t(11, "fp-note", "fp-author", "作者")],
      dropped: [
        { actionEventId: "x", reason: "跨 app 的转移暂不建模", order: 1 },
        { actionEventId: "z", reason: "页面没有指纹", order: 1, primitive: "act.launch" },
        { actionEventId: "y", reason: "目标只有坐标，没有稳定标识", order: 8 },
      ],
    };
    const pb = toPlaybook(APP, events, ex, (_a, fp) => fp.replace("fp-", "n-"));
    assert.ok(!("reason" in pb));
    assert.deepEqual(pb.steps.map((x) => `${x.from}→${x.to}`), ["n-home→n-search", "n-search→n-results"]);
    assert.equal(pb.template, "搜索“{参数}”看第一条");
  });
});

describe("多参数任务（P1-4）", () => {
  test("两个参数：输入各记各的占位，复用时不串位", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
      ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "s", payload }) as never;
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "搜索“露营”并把结果发给“阿远”", mode: "learning", playbook_id: null, pending_action_id: null }),
      ev(2, "ActionRequested", { primitive: "act.input", channel: "L0", args: { text: "露营" }, target: null, via_skill: null, inverse: null }),
      ev(3, "ActionRequested", { primitive: "act.input", channel: "L0", args: { text: "阿远" }, target: null, via_skill: null, inverse: null }),
    ];
    const t = (order: number, action: { primitive: string; args: Record<string, unknown> }) => ({ app: APP, fromFingerprint: "fp-a", fromActivity: "a", toFingerprint: "fp-a", toActivity: "a", action: { ...action, target: null }, subgoal: "s", order });
    const ex = {
      transitions: [
        t(2, { primitive: "act.input", args: { text: "{{参数1}}" } }),
        t(3, { primitive: "act.input", args: { text: "{{参数2}}" } }),
      ],
      dropped: [],
    };
    const pb = toPlaybook(APP, events, ex, (_a, fp) => fp.replace("fp-", "n-"));
    assert.ok(!("reason" in pb), `不该被拒：${"reason" in pb ? pb.reason : ""}`);
    assert.equal(pb.template, "搜索“{参数1}”并把结果发给“{参数2}”");
    assert.deepEqual(pb.steps.map((x) => x.action.args["text"]), ["{{参数1}}", "{{参数2}}"]);
  });
});

describe("负向标注：生成与使用", () => {
  const INTENT = "在美团找奶茶店，搜索“{参数}”";

  test("只对同一类任务提示；随时间衰减，过一周不再提示", async () => {
    await learnRun("n1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    const store = KnowledgeStore.open(kdir());
    const home = store.lookup(APP, "fp-home")!.nodeId;
    assert.deepEqual(store.negativeHints(APP, home, INTENT, clock).map((h) => h.label), ["超市"]);
    assert.deepEqual(store.negativeHints(APP, home, "在美团买日用品", clock), [], "别的任务不受影响");
    assert.deepEqual(store.negativeHints(APP, home, INTENT, clock + 7 * 24 * 3600 * 1000), [], "一周后衰减到不再提示");
  });

  test("规划时在当前页面看到“以往经验”", async () => {
    await learnRun("n1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    const seen: string[][] = [];
    const watcher: Planner = {
      async next(v) {
        if (v.observation.fingerprint === "fp-home") seen.push(v.hints ?? []);
        return learner.next(v);
      },
    };
    const phone = new Phone();
    const writer = new TrajectoryWriter({ root: traj(), now: () => clock++, fsync: false });
    await runTask(
      {
        writer,
        gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(traj(), writer),
        observer: phone,
        planner: watcher,
        notifier: { leak: async () => true },
        now: () => clock,
        newId: () => "pa",
        autonomy: null,
        socialQuotaRemaining: 0,
        maxStepsPerAttempt: 5,
        pages: KnowledgeStore.open(kdir()),
      },
      { runId: "n2", scope: ACC_A, deviceId: "dev-1", trigger: "user", mode: "learning", taskText: "在美团找奶茶店，搜索“椰子水”", subgoals: [{ id: "open", description: "打开美团", acceptanceRules: ["在首页"], accept: (o) => o.fingerprint === "fp-home" }, { id: "find", description: "进入奶茶店", acceptanceRules: ["在奶茶店"], accept: (o) => o.fingerprint === "fp-tea-shop" }] },
    );
    assert.ok(seen.length > 0);
    assert.match(seen[0]!.join(""), /点「超市」走了弯路/);
  });

});

describe("失败归因接入进化", () => {
  test("失败的运行做归因并存进处理记录；根因是找不到入口、落在已有的边上时打负向标注", async () => {
    await learnRun("a1", ACC_A, learner, ["open", "find", "search"]);
    await evolve();
    // 第二次：在首页点了“美食”后放弃（模拟：模型知道要找奶茶店，但在美食页找不到入口）
    let n = 0;
    const lost: Planner = {
      async next(v) {
        if (v.subgoal.id === "open") return learner.next(v);
        n++;
        if (n === 1 && v.observation.fingerprint === "fp-home") return { kind: "act", action: tap("美食") };
        return { kind: "give_up", reason: "找不到奶茶店入口" };
      },
    };
    const r = await learnRun("a2", ACC_A, lost, ["open", "find"]);
    assert.equal(r.outcome, "fail");
    const tapSeq = readRun(traj(), ACC_A, "a2").events.find((e) => e.type === "ActionRequested" && e.payload.target?.text === "美食")!.seq;
    const [rep] = await abstractAll({
      trajectoryRoot: traj(),
      store: KnowledgeStore.open(kdir()),
      ledger: ProcessedLedger.open(join(root, "evolution", "processed.json")),
      now: clock,
      review: PASS,
      failureReviewer: { review: async () => ({ primary: "app_gap", secondary: null, rootSeq: tapSeq, reason: "进了美食页但不知道奶茶店入口" }) },
    });
    assert.equal(rep!.attribution?.primary, "app_gap");
    assert.deepEqual(rep!.negatives?.map((x) => [x.label, x.why]), [["美食", "attributed_gap"]]);
    assert.equal(ProcessedLedger.open(join(root, "evolution", "processed.json")).get("a2")?.attribution?.primary, "app_gap");
  });

  test("规则能确定环境因素：没有模型 reviewer 也能完成归因并进入处理账本", async () => {
    class ImeBroken extends Phone {
      override async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
        if (primitive === "act.input") return { ok: false, error: "当前输入法不是 ADBKeyBoard", gate: { id: "input_method", what: "w", why: "w", completionCondition: "c" } };
        return super.execute(primitive, args, target);
      }
    }
    const stuck: Planner = {
      async next(v) {
        if (v.subgoal.id === "open") return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { package: APP }, target: null, targetKey: null, inverse: null } };
        if (!v.lastExecution) return { kind: "act", action: { primitive: "act.input", channel: "L0", args: { text: "x" }, target: null, targetKey: null, inverse: null } };
        return { kind: "give_up", reason: "输入法坏了" };
      },
    };
    const r = await learnRun("e1", ACC_A, stuck, ["open", "find"], new ImeBroken());
    assert.equal(r.outcome, "fail");
    const [rep] = await abstractAll({
      trajectoryRoot: traj(),
      store: KnowledgeStore.open(kdir()),
      ledger: ProcessedLedger.open(join(root, "evolution", "processed.json")),
      now: clock,
      review: PASS,
    });
    assert.equal(rep!.attribution?.primary, "environment");
    assert.ok(!rep!.attributionPending);
    assert.equal(ProcessedLedger.open(join(root, "evolution", "processed.json")).has("e1"), true);
  });

  test("规则判不了、模型复核不可用：归因待研究，不写入处理账本；下次有可用复核时再研究同一运行", async () => {
    let n = 0;
    const lost: Planner = {
      async next(v) {
        if (v.subgoal.id === "open") return learner.next(v);
        n++;
        if (n === 1 && v.observation.fingerprint === "fp-home") return { kind: "act", action: tap("美食") };
        return { kind: "give_up", reason: "找不到奶茶店入口" };
      },
    };
    const r = await learnRun("b1", ACC_A, lost, ["open", "find"]);
    assert.equal(r.outcome, "fail");
    const ledgerFile = join(root, "evolution", "processed.json");
    const pending = await abstractAll({
      trajectoryRoot: traj(),
      store: KnowledgeStore.open(kdir()),
      ledger: ProcessedLedger.open(ledgerFile),
      now: clock,
      review: PASS,
      failureReviewer: { review: async () => ({ unavailable: "超时" }) },
    });
    assert.equal(pending[0]!.attributionPending, true);
    assert.equal(pending[0]!.attributionReason, "超时");
    assert.equal(ProcessedLedger.open(ledgerFile).has("b1"), false, "待研究不记成已处理");

    // 没配置复核也一样待研究
    const noReviewer = await abstractAll({
      trajectoryRoot: traj(),
      store: KnowledgeStore.open(kdir()),
      ledger: ProcessedLedger.open(ledgerFile),
      now: clock,
      review: PASS,
    });
    assert.equal(noReviewer[0]!.attributionPending, true);
    assert.equal(ProcessedLedger.open(ledgerFile).has("b1"), false);

    const again = await abstractAll({
      trajectoryRoot: traj(),
      store: KnowledgeStore.open(kdir()),
      ledger: ProcessedLedger.open(ledgerFile),
      now: clock,
      review: PASS,
      failureReviewer: { review: async () => ({ primary: "app_gap", secondary: null, rootSeq: 1, reason: "找不到入口" }) },
    });
    assert.equal(again.length, 1, "待研究的运行下次还要再研究");
    assert.equal(again[0]!.attribution?.primary, "app_gap");
    assert.ok(!again[0]!.attributionPending);
    assert.equal(ProcessedLedger.open(ledgerFile).has("b1"), true);
  });
});


describe("页内动作进流程", () => {
  const ev = (seq: number, type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload, ...extra }) as never;
  const obs = (seq: number, fp: string) =>
    ev(seq, "ObservationTaken", { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: `${APP}.Index`, fingerprint: fp, node_id: null, temp_page_id: null, screen_visible: true });

  test("只有坐标、但带控件名字的点击：仍能进流程，且是同一页面内的步骤（真机：我页的「收藏」栏目）", () => {
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "在收藏里说出有几个专辑", mode: "learning", playbook_id: null, pending_action_id: null }),
      obs(2, "fp-me"),
      ev(3, "ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target: { bounds: [462, 962, 654, 1094], label: "收藏" }, via_skill: null, inverse: null }),
      ev(4, "GuardDecided", { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false }, { causation_id: "e3" }),
      ev(5, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 300 }, { causation_id: "e3" }),
      obs(6, "fp-fav"),
      ev(7, "SubgoalAccepted", { subgoal_id: "task", rule_results: { planner_claimed: true }, claim: "3 个" }),
    ];
    const ex = extractTransitions(events);
    assert.equal(ex.transitions.length, 1, JSON.stringify(ex.dropped));
    assert.deepEqual(ex.transitions[0]!.action.target, { text: "收藏" }, "控件名字当定位文本");
    const pb = toPlaybook(APP, events, ex, (_a, fp) => `n-${fp}`);
    assert.ok(!("reason" in pb), "reason" in pb ? pb.reason : "");
    assert.deepEqual(pb.steps.map((s) => `${s.from}→${s.to}`), ["n-fp-me→n-fp-fav"]);
  });

  test("同一页面内的动作（前后同一节点）也留下步骤，不被当成自环丢掉", () => {
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "切到收藏栏目", mode: "learning", playbook_id: null, pending_action_id: null }),
      obs(2, "fp-me"),
      ev(3, "ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target: { text: "收藏" }, via_skill: null, inverse: null }),
      ev(4, "GuardDecided", { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false }, { causation_id: "e3" }),
      ev(5, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 300 }, { causation_id: "e3" }),
      obs(6, "fp-me"),
      ev(7, "SubgoalAccepted", { subgoal_id: "task", rule_results: { planner_claimed: true }, claim: "好了" }),
    ];
    const ex = extractTransitions(events);
    const pb = toPlaybook(APP, events, ex, () => "n-me");
    assert.ok(!("reason" in pb));
    assert.equal(pb.steps.length, 1);
    assert.equal(pb.steps[0]!.from, pb.steps[0]!.to, "同一页面内的步骤：起止节点相同");
  });
});

describe("滑动进流程", () => {
  const ev = (seq: number, type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "r", seq, ts: "2026-12-08T10:00:00.000Z", scope: ACC_A, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload, ...extra }) as never;
  const obs = (seq: number, fp: string) =>
    ev(seq, "ObservationTaken", { frame: null, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: APP, activity: `${APP}.Index`, fingerprint: fp, node_id: null, temp_page_id: null, screen_visible: true });

  test("滑动只记方向：像素不进球，换分辨率也能用", () => {
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "看看列表", mode: "learning", playbook_id: null, pending_action_id: null }),
      obs(2, "fp-list"),
      ev(3, "ActionRequested", { primitive: "act.swipe", channel: "L0", args: { x1: 720, y1: 1920, x2: 720, y2: 640 }, target: null, via_skill: null, inverse: null }),
      ev(4, "GuardDecided", { verdict: "allow", risk_tier: "R0", matched_rules: [], model_judged: false, timed_out: false, autonomy_applied: false }, { causation_id: "e3" }),
      ev(5, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 300 }, { causation_id: "e3" }),
      obs(6, "fp-list"),
      ev(7, "SubgoalAccepted", { subgoal_id: "task", rule_results: { planner_claimed: true }, claim: "看完了" }),
    ];
    const ex = extractTransitions(events);
    assert.equal(ex.transitions.length, 1, JSON.stringify(ex.dropped));
    assert.deepEqual(ex.transitions[0]!.action.args, { direction: "up" });
    const pb = toPlaybook(APP, events, ex, () => "n-list");
    assert.ok(!("reason" in pb));
    assert.deepEqual(pb.steps.map((s) => [s.action.primitive, s.action.args]), [["act.swipe", { direction: "up" }]]);
  });

  test("容器滑动只保留区域、稳定资源 ID 和方向比例，缺少定位证据时拒绝入库", () => {
    const extract = (containerId?: string) => extractTransitions([
      ev(1, "RunStarted", { trigger: "user", task_text: "看看列表", mode: "learning" }),
      ev(2, "ObservationTaken", { package: APP, activity: ".Shop", fingerprint: "fp-list", screen: { width: 1440, height: 2560 } }),
      ev(3, "ActionRequested", { primitive: "act.swipe", channel: "L0", args: { x1: 720, y1: 1600, x2: 720, y2: 640,
        container: [360,400,1440,2048], ratio: 0.6, containerId }, target: null, via_skill: null, inverse: null }),
      ev(4, "GuardDecided", { verdict: "allow", risk_tier: "R0" }, { causation_id: "e3" }),
      ev(5, "ActionExecuted", { ok: true, screen_changed: true, duration_ms: 300 }, { causation_id: "e3" }),
      obs(6, "fp-list"),
      ev(7, "SubgoalAccepted", { subgoal_id: "task", rule_results: { planner_claimed: true } }),
    ]);
    assert.equal(extract().transitions.length, 0);
    assert.equal(extract("用户输入").transitions.length, 0);
    assert.deepEqual(extract("app:id/list").transitions[0]?.action.args, {
      containerId: "app:id/list", ratio: 0.6, region: "right", layout: "portrait", containerDirection: "up",
    });
  });

  test("照流程执行滑动：按当前屏宽高换算成像素", async () => {
    const { PlaybookPlanner } = await import("../execution/playbook-planner.ts");
    const pb = { id: "pb-1", app: APP, template: "看看列表", steps: [{ from: "n-list", to: "n-list", action: { primitive: "act.swipe", args: { direction: "up" }, target: null } }], outcomes: [], invalid: false };
    const inner: Planner = { next: async () => ({ kind: "give_up", reason: "模型接手" }) };
    const planner = new PlaybookPlanner({ playbook: pb, params: [], inner, pages: { lookup: () => ({ nodeId: "n-list", kind: null, name: "列表", matchedBy: "exact", similarity: 1 }) } as never });
    const view = {
      subgoal: { id: "task", description: "", acceptanceRules: [] },
      observation: { package: APP, activity: `${APP}.Index`, fingerprint: "fp-list", texts: [], inputFocused: false, composerText: null, pageKind: null, screen: { width: 1440, height: 2560 } },
      feedback: null,
      attempt: 1,
      lastExecution: null,
      lastDecision: null,
    } as never;
    const step = await planner.next(view);
    assert.ok(step.kind === "act");
    assert.equal(step.action.primitive, "act.swipe");
    assert.deepEqual(step.action.args, { x1: 720, y1: 1843, x2: 720, y2: 384 });
  });
});

describe("流程生成时补页面节点", () => {
  test("页面图里没有的页面：补一个节点，再解析复用同一个", () => {
    const store = KnowledgeStore.open(kdir());
    const resolve = resolveOrCreateNode(store, { source: "exploration", runId: "r1", judged: "dual_judge" }, clock);
    const id = resolve(APP, "fp-unknown-page", undefined, "A.Somewhere");
    const node = store.graph(APP)?.node(id);
    assert.ok(node, "节点已补进页面图");
    assert.deepEqual(node!.fingerprints, ["fp-unknown-page"], "指纹登记在节点上");
    assert.equal(resolve(APP, "fp-unknown-page", undefined, "A.Somewhere"), id, "第二次解析命中同一节点");
  });

  test("没有裁判来源时不补节点：只返回占位 ID，不写知识", () => {
    const store = KnowledgeStore.open(kdir());
    const resolve = resolveOrCreateNode(store, { source: "exploration", runId: "r2", judged: "none" }, clock);
    const id = resolve(APP, "fp-other", undefined, "A.Other");
    assert.ok(id.startsWith("n-"));
    assert.equal(store.graph(APP)?.node(id), undefined, "judged=none 不写知识");
  });
});
