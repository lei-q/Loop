import assert from "node:assert/strict";
import { writeFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Confidence } from "../shared/confidence.ts";
import { KnowledgeError, PageGraph, type PageNode } from "./page-graph.ts";
import { KnowledgeStore, type KnowledgeChange, type Provenance } from "./store.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 8);
const APP = "com.xingin.xhs";
const JUDGED: Provenance = { source: "exploration", runId: "run-1", judged: "dual_judge" };
const UNJUDGED: Provenance = { source: "exploration", runId: "run-2", judged: "none" };

const node = (id: string, fp: string, over: Partial<PageNode> = {}) => ({
  id,
  name: id,
  kind: null,
  fingerprints: [fp],
  deepLink: null,
  isHome: false,
  lastVerifiedVersion: null,
  ...over,
});
const tapEdge = (id: string, from: string, to: string, text: string) => ({ id, from, to, action: { primitive: "act.tap", args: {}, target: { text } } });

function expectK(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof KnowledgeError && e.code === code);
}

describe("置信度（共享内核）", () => {
  test("3 次成功 0 次失败正好晋升为可信；两周不用会降回候选", () => {
    const c = new Confidence([{ at: T0, success: true }, { at: T0, success: true }, { at: T0, success: true }]);
    assert.equal(c.score(T0), 0.8);
    assert.equal(c.isTrusted(T0), true);
    assert.ok(Math.abs(c.score(T0 + 14 * DAY) - 2.5 / 3.5) < 1e-9);
    assert.equal(c.isTrusted(T0 + 14 * DAY), false);
  });

  test("按整天衰减：同一天内相隔几分钟的 3 次成功就能晋升（真机数据发现）", () => {
    const c = new Confidence([0, 1, 2].map((i) => ({ at: T0 + i * 60_000, success: true })));
    assert.equal(c.isTrusted(T0 + 30 * 60_000), true);
  });

  test("失败权重高于成功，涉及提交点的失败更高", () => {
    const base = new Confidence([{ at: T0, success: true }]);
    const fail = base.record({ at: T0, success: false });
    const commitFail = base.record({ at: T0, success: false, commit: true });
    assert.equal(fail.score(T0), 2 / 5);
    assert.equal(commitFail.score(T0), 2 / 6);
  });
});

describe("页面图不变量（D-8）", () => {
  test("同一 app 内一个指纹只对应一个节点；每个 app 只有一个首页", () => {
    const g = new PageGraph(APP);
    g.addNode({ ...node("home", "fp-home", { isHome: true }), invalid: false, annotations: [] });
    expectK(() => g.addNode({ ...node("other", "fp-home"), invalid: false, annotations: [] }), "duplicate_fingerprint");
    expectK(() => g.addNode({ ...node("home2", "fp-h2", { isHome: true }), invalid: false, annotations: [] }), "duplicate_home");
  });

  test("边的两端必须存在；节点只能标失效，失效后不再匹配，也不参与寻路", () => {
    const g = new PageGraph(APP);
    g.addNode({ ...node("home", "fp-home", { isHome: true }), invalid: false, annotations: [] });
    g.addNode({ ...node("search", "fp-search", { kind: "search" }), invalid: false, annotations: [] });
    expectK(() => g.addEdge({ ...tapEdge("e0", "home", "nowhere", "x"), outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] }), "dangling_edge");
    g.addEdge({ ...tapEdge("e1", "home", "search", "搜索"), outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] });
    assert.equal(g.pathFromHome("search")?.length, 1);
    g.invalidateNode("search");
    assert.equal(g.matchNode("fp-search"), null);
    assert.equal(g.pathFromHome("search"), null);
    assert.ok(g.node("search"), "失效节点仍然保留，引用不会断");
  });

  test("负向标注只降低优先级、不禁止；随时间衰减；同一类任务成功经过才清除（D-13）", () => {
    const g = new PageGraph(APP);
    g.addNode({ ...node("home", "fp-home", { isHome: true }), invalid: false, annotations: [] });
    g.addNode({ ...node("market", "fp-market"), invalid: false, annotations: [] });
    g.addEdge({ ...tapEdge("e", "home", "market", "超市"), outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] });
    const fresh = g.edgePriority("e", "找奶茶店", T0);
    g.addNegative("e", "找奶茶店", T0);
    const marked = g.edgePriority("e", "找奶茶店", T0);
    assert.ok(marked < fresh && marked > 0);
    assert.equal(g.edgePriority("e", "买日用品", T0), fresh, "只影响同一个任务意图");
    assert.ok(g.edgePriority("e", "找奶茶店", T0 + 9 * DAY) > marked, "随时间恢复");
    g.recordEdgeOutcome("e", { at: T0, success: true }, "9.1.0", "买日用品");
    assert.equal(g.edge("e")!.negatives.length, 1, "别的任务成功经过，不清除这类任务的标注");
    g.recordEdgeOutcome("e", { at: T0, success: true }, null);
    assert.equal(g.edge("e")!.negatives.length, 1, "不知道是哪类任务的成功，不清除");
    g.recordEdgeOutcome("e", { at: T0, success: true }, null, "找奶茶店");
    assert.equal(g.edge("e")!.negatives.length, 0, "同一类任务成功经过，清除");
    assert.equal(g.edge("e")!.lastVerifiedVersion, "9.1.0");
  });
});

describe("知识库：唯一写入口是入库", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kn-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const seed: KnowledgeChange = {
    app: APP,
    nodes: [node("home", "fp-home", { isHome: true }), node("search", "fp-search", { kind: "search", deepLink: "xhsdiscover://search" })],
    edges: [tapEdge("e-search", "home", "search", "搜索")],
  };

  test("正面知识必须经过双重裁判；负向标注不需要", () => {
    const s = KnowledgeStore.open(dir);
    expectK(() => s.admit(seed, UNJUDGED, T0), "not_judged");
    s.admit(seed, JUDGED, T0);
    s.admit({ app: APP, negatives: [{ edgeId: "e-search", intent: "x" }] }, UNJUDGED, T0);
    expectK(() => s.admit({ app: APP, outcomes: [{ edgeId: "e-search", success: true }] }, UNJUDGED, T0), "not_judged");
    s.admit({ app: APP, outcomes: [{ edgeId: "e-search", success: false }] }, UNJUDGED, T0);
  });

  test("两个实例并发读改写，重复轨迹只计一次，事务中途失败无局部更新", () => {
    const first = KnowledgeStore.open(dir);
    const second = KnowledgeStore.open(dir);
    first.admit(seed, JUDGED, T0);
    for (const [store, runId] of [[first, "r1"], [second, "r2"], [first, "r2"]] as const) {
      store.admit({ app: APP, outcomes: [{ edgeId: "e-search", success: true, runId }] }, JUDGED, T0);
    }
    assert.throws(() => second.transaction(draft => {
      draft.admit({ app: APP, invalidate: { nodes: ["search"] } }, JUDGED, T0);
      throw Error("中断");
    }), /中断/);
    const graph = KnowledgeStore.open(dir).graph(APP)!;
    assert.deepEqual(graph.edge("e-search")!.outcomes.map(o => o.runId), ["r1", "r2"]);
    assert.equal(graph.node("search")!.invalid, false);
  });

  test("进程在提交后、投影前退出，重新打开能恢复并清空待投影记录", () => {
    KnowledgeStore.open(dir).admit(seed, JUDGED, T0);
    const db = new DatabaseSync(join(dir, ".changes.sqlite"));
    const snapshot = KnowledgeStore.open(dir).graph(APP)!.toSnapshot();
    snapshot.nodes[0]!.lastVerifiedVersion = "2.0";
    db.prepare("INSERT INTO pending VALUES (?, ?)").run(APP + ".graph.json", JSON.stringify(snapshot));
    assert.equal(KnowledgeStore.open(dir).graph(APP)!.node("home")!.lastVerifiedVersion, "2.0");
    assert.equal(db.prepare("SELECT * FROM pending").all().length, 0);
    db.close();
  });

  test("实测耗时和失败样本改变选路，失效节点退出导航", () => {
    const store = KnowledgeStore.open(dir);
    store.admit(seed, JUDGED, T0);
    store.admit({ app: APP, nodes: [node("menu", "fp-menu")], edges: [tapEdge("a", "home", "menu", "菜单"), tapEdge("b", "menu", "search", "搜索")],
      outcomes: [{ edgeId: "e-search", success: false }, { edgeId: "a", success: true, durationMs: 300 },
        { edgeId: "b", success: true, durationMs: 300 }] }, JUDGED, T0);
    assert.deepEqual(store.graph(APP)!.pathBetween("home", "search", T0)?.map(e => e.id), ["a", "b"]);
    store.admit({ app: APP, invalidate: { nodes: ["menu"] } }, JUDGED, T0);
    assert.deepEqual(store.graph(APP)!.pathBetween("home", "search", T0)?.map(e => e.id), ["e-search"]);
  });

  test("一次变更违反任何不变量就整次拒绝，知识库保持原样", () => {
    const s = KnowledgeStore.open(dir);
    s.admit(seed, JUDGED, T0);
    expectK(() => s.admit({ app: APP, nodes: [node("x", "fp-x")], edges: [tapEdge("bad", "x", "missing", "y")] }, JUDGED, T0), "dangling_edge");
    assert.equal(s.graph(APP)!.node("x"), undefined);
    assert.equal(KnowledgeStore.open(dir).graph(APP)!.node("x"), undefined);
  });

  test("落盘后重新打开，查询结果一致；入库日志记录来源", () => {
    KnowledgeStore.open(dir).admit(seed, JUDGED, T0);
    const s = KnowledgeStore.open(dir);
    assert.deepEqual(s.lookup(APP, "fp-search"), { nodeId: "search", kind: "search", name: "search", matchedBy: "exact", similarity: 1 });
    assert.equal(s.deepLinkFor("fp-search"), "xhsdiscover://search");
    assert.deepEqual(s.pathFromHome("fp-search"), [{ primitive: "act.tap", args: {}, target: { text: "搜索" } }]);
    const log = readFileSync(join(dir, "admissions.jsonl"), "utf8").trim().split("\n");
    assert.equal(JSON.parse(log[0]!).provenance.source, "exploration");
  });

  test("拒绝不合法的 app 包名", () => {
    expectK(() => KnowledgeStore.open(dir).admit({ ...seed, app: "../evil" }, JUDGED, T0), "bad_app");
    assert.ok(!existsSync(join(dir, "../evil.graph.json")));
  });
});

describe("指纹相似度匹配", () => {
  const base = Array.from({ length: 40 }, (_, i) => i * 10);
  const variant = [...base.slice(0, 38), 1001, 1002].sort((a, b) => a - b); // 与 base 相似度约 0.9
  const other = Array.from({ length: 40 }, (_, i) => 5000 + i); // 完全不同

  function graph(): PageGraph {
    const g = new PageGraph(APP);
    g.addNode({ ...node("search", "fp-a", { kind: "search", activity: "SearchActivity", sketches: { "fp-a": base } }), invalid: false, annotations: [] });
    return g;
  }

  test("相似度计算", async () => {
    const { jaccard } = await import("../shared/skeleton.ts");
    assert.equal(jaccard(base, base), 1);
    assert.equal(jaccard(base, other), 0);
    assert.ok(Math.abs(jaccard(base, variant) - 38 / 42) < 1e-9);
  });

  test("指纹不同但骨架相似、activity 相同：相似命中", () => {
    const m = graph().match("fp-b", variant, "SearchActivity", 0.7);
    assert.equal(m?.node.id, "search");
    assert.equal(m?.by, "similar");
  });

  test("相似度低于阈值、或 activity 不同：不命中", () => {
    assert.equal(graph().match("fp-b", other, "SearchActivity", 0.7), null);
    assert.equal(graph().match("fp-b", variant, "ChatActivity", 0.7), null);
    assert.equal(graph().match("fp-b", variant, "SearchActivity", 0.95), null);
  });

  test("精确命中优先；记为变体后可精确命中", () => {
    const g = graph();
    assert.equal(g.match("fp-a", other, "X", 0.7)?.by, "exact");
    g.addFingerprint("search", "fp-b", variant);
    assert.equal(g.match("fp-b", undefined, undefined, 0.7)?.by, "exact");
  });
});

describe("playbook", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pb-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const seed: KnowledgeChange = { app: APP, nodes: [node("home", "fp-home", { isHome: true }), node("search", "fp-search")], edges: [tapEdge("e1", "home", "search", "搜索")] };
  const steps = [
    { from: "home", action: { primitive: "act.tap", args: {}, target: { text: "搜索" } }, to: "search" },
    { from: "search", action: { primitive: "act.input", args: { text: "{{参数}}" }, target: null }, to: "search" },
  ];

  test("共享导航边连续失败，只暂停引用同版本的流程，复验后按流程恢复", () => {
    const store = KnowledgeStore.open(dir);
    store.admit(
      {
        ...seed,
        playbooks: ["first", "second", "older"].map((id) => ({ id, app: APP, template: id, steps })),
        playbookOutcomes: ["first", "second", "older"].map((playbookId) => ({
          playbookId,
          success: true,
          appVersion: playbookId === "older" ? "1" : "2",
        })),
      },
      JUDGED,
      T0,
    );
    for (const i of [1, 1, 2])
      store.admit(
        { app: APP, outcomes: [{ edgeId: "e1", success: false, version: "2", runId: "bad-" + i }] },
        UNJUDGED,
        T0 + i,
      );
    const queued = () => store.revalidationDue(T0 + 8).map((j) => j.playbook.id);
    assert.deepEqual(queued(), ["first", "second"]);
    assert.equal(store.playbookPrecondition(store.playbook("first")!, T0 + 8).ok, false);
    assert.equal(store.playbookPrecondition(store.playbook("first")!).ok, true);
    store.admit(
      { app: APP, playbookOutcomes: [{ playbookId: "first", success: true, runId: "retry", appVersion: "2" }] },
      { source: "reuse", runId: "retry", judged: "run_verified" },
      T0 + 5,
    );
    assert.deepEqual(queued(), ["second"]);
    assert.ok(store.playbookPrecondition(store.playbook("first")!, T0 + 8).ok);
  });

  test("同一知识内容版本不随成败变化，过期引用拒绝回放，旧快照沿用节点校验", () => {
    const store = KnowledgeStore.open(dir);
    const pb = { id: "manual", app: APP, template: "搜索“{参数}”", steps };
    const env = { appVersion: "9.49.0", locale: "zh-CN", layout: "portrait" as const, verifiedAt: T0, runId: "run-1" };
    store.admit(
      {
        ...seed,
        playbooks: [pb],
        playbookOutcomes: [
          { playbookId: pb.id, runId: env.runId, appVersion: env.appVersion, environment: env, success: true },
        ],
        profiles: [
          {
            fingerprint: "fp-home",
            environment: { version: env.appVersion, locale: env.locale },
            features: { layout: env.layout, anchors: ["搜索"], containers: [], dynamic: false, input: false },
          },
        ],
        outcomes: [{ edgeId: "e1", success: true, runId: env.runId, version: env.appVersion }],
      },
      JUDGED,
      T0,
    );
    const first = store.playbook(pb.id)!;
    assert.deepEqual(first.revision?.environments, [env]);
    const oldGraph = store.graph(APP)!.toSnapshot();
    for (const row of [...oldGraph.edges, ...oldGraph.nodes]) delete row.revision;
    assert.deepEqual(first.revision?.source, JUDGED);
    assert.deepEqual(store.graph(APP)?.edge("e1")?.revision?.environments, [env]);
    assert.deepEqual(store.graph(APP)?.node("home")?.revision?.environments, [env]);
    assert.equal(first.dependencies?.length, 1);
    assert.equal(first.dependencies?.[0]?.id, "e1");
    store.admit(
      { app: APP, playbookOutcomes: [{ playbookId: pb.id, success: false, runId: "fail" }] },
      UNJUDGED,
      T0 + 1,
    );
    assert.deepEqual(store.playbook(pb.id)?.revision, first.revision);
    expectK(
      () => store.admit({ app: APP, playbooks: [{ ...pb, steps: [steps[0]!] }] }, JUDGED, T0),
      "playbook_conflict",
    );
    const current = KnowledgeStore.open(dir);
    assert.ok(current.playbookPrecondition(current.playbook(pb.id)!).ok);
    const changed = structuredClone(first);
    changed.steps[0]!.action.target = { text: "设置" };
    assert.equal(current.playbookPrecondition(changed).ok, false);
    current.admit({ app: APP, invalidate: { edges: ["e1"] } }, UNJUDGED, T0 + 2);
    const invalid = KnowledgeStore.open(dir);
    assert.match(invalid.playbookPrecondition(invalid.playbook(pb.id)!).problems.join(""), /第 1 步.*失效/);
    const legacy = { ...pb, outcomes: first.outcomes, invalid: false };
    writeFileSync(join(dir, APP + ".graph.json"), JSON.stringify(oldGraph));
    writeFileSync(join(dir, "playbooks.json"), JSON.stringify([legacy]));
    const old = KnowledgeStore.open(dir);
    assert.deepEqual(old.playbook(pb.id), legacy);
    assert.ok(old.playbookPrecondition(old.playbook(pb.id)!).ok);
    old.admit({ app: APP, invalidate: { nodes: ["search"] } }, UNJUDGED, T0 + 3);
    assert.equal(old.playbookPrecondition(old.playbook(pb.id)!).ok, false);
  });

  test("任务模板：引号中的对象值换成参数", async () => {
    const { templateOf } = await import("./playbook.ts");
    assert.deepEqual(templateOf("在小红书搜索“露营”，告诉我第一条"), { template: "在小红书搜索“{参数}”，告诉我第一条", params: ["露营"] });
  });

  test("入库：需要裁判；引用的页面节点必须存在；同 ID 只记结果", () => {
    const s = KnowledgeStore.open(dir);
    s.admit(seed, JUDGED, T0);
    const pb = { id: "pb-1", app: APP, template: "搜索“{参数}”", steps };
    expectK(() => s.admit({ app: APP, playbooks: [pb], playbookOutcomes: [{ playbookId: "pb-1", success: true }] }, UNJUDGED, T0), "not_judged");
    expectK(() => s.admit({ app: APP, playbooks: [{ ...pb, steps: [{ ...steps[0]!, to: "nowhere" }] }] }, JUDGED, T0), "dangling_playbook");
    s.admit({ app: APP, playbooks: [pb], playbookOutcomes: [{ playbookId: "pb-1", success: true }] }, JUDGED, T0);
    s.admit({ app: APP, playbooks: [pb], playbookOutcomes: [{ playbookId: "pb-1", success: true }] }, JUDGED, T0);
    const reopened = KnowledgeStore.open(dir);
    assert.equal(reopened.playbook("pb-1")!.outcomes.length, 2, "落盘后重新打开仍在；同 ID 不重复创建");
  });

  test("召回：可信的在前；3 次成功晋升为可信；失败不需要裁判", () => {
    const s = KnowledgeStore.open(dir);
    s.admit(seed, JUDGED, T0);
    s.admit({ app: APP, playbooks: [{ id: "pb-a", app: APP, template: "t", steps }, { id: "pb-b", app: APP, template: "t", steps: [steps[0]!] }] }, JUDGED, T0);
    for (let i = 0; i < 3; i++) s.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-b", success: true }] }, JUDGED, T0);
    s.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-a", success: false }] }, UNJUDGED, T0);
    assert.deepEqual(s.findPlaybooks("t", T0).map((x) => [x.playbook.id, x.state]), [["pb-b", "trusted"], ["pb-a", "candidate"]]);
    assert.deepEqual(s.findPlaybooks("别的模板", T0), []);
  });

  test("同为候选：刚失败过的旧做法排在刚学会的新做法后面（真机：按次数会打平）", () => {
    const s = KnowledgeStore.open(dir);
    s.admit(seed, JUDGED, T0);
    s.admit({ app: APP, playbooks: [{ id: "pb-old", app: APP, template: "t", steps }, { id: "pb-new", app: APP, template: "t", steps: [steps[0]!] }] }, JUDGED, T0);
    for (let i = 0; i < 3; i++) s.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-old", success: true }] }, JUDGED, T0);
    s.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-old", success: false }] }, UNJUDGED, T0);
    s.admit({ app: APP, playbookOutcomes: [{ playbookId: "pb-new", success: true }] }, JUDGED, T0);
    assert.deepEqual(s.findPlaybooks("t", T0).map((x) => [x.playbook.id, x.state]), [["pb-new", "candidate"], ["pb-old", "candidate"]]);
  });
});
