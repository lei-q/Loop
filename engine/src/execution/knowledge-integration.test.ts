import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { PrimitiveManifest, RuleBook } from "../governance/aggregates.ts";
import { PrimitiveGateway, type Executor } from "../governance/gateway.ts";
import { GuardService } from "../governance/guard.ts";
import { TrajectoryPendingActions } from "../governance/pending-action.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import type { Scope, TargetElement } from "../trajectory/events.ts";
import { readRun, TrajectoryWriter } from "../trajectory/writer.ts";
import { navigationFrom } from "./knowledge-adapters.ts";
import { runTask, type LoopDeps, type Observation, type Observer, type Planner, type TaskSpec } from "./loop.ts";

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const APP = "com.xingin.xhs";

/** 首页 → 搜索页（输入框获得焦点）→ 按回车进入结果页。 */
class SearchPhone implements Observer, Executor {
  page: "home" | "search" | "results" = "search";
  async observe(): Promise<Observation> {
    return {
      package: APP,
      activity: this.page,
      fingerprint: `fp-${this.page}`,
      texts: this.page === "results" ? ["露营装备", "综合"] : [this.page],
      inputFocused: this.page === "search",
      composerText: this.page === "search" ? "露营装备" : null,
      pageKind: null,
    };
  }
  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null) {
    if (primitive === "act.key" && args["key"] === "ENTER" && this.page === "search") this.page = "results";
    else if (primitive === "act.tap" && target?.text === "搜索" && this.page === "home") this.page = "search";
    else return { ok: false, error: "无效" };
    return { ok: true, error: null };
  }
}

let root: string;
let clock: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kint-"));
  clock = Date.UTC(2026, 11, 8, 10, 0, 0);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function knowledge(): KnowledgeStore {
  const k = KnowledgeStore.open(join(root, "knowledge"));
  k.admit(
    {
      app: APP,
      nodes: [
        { id: "home", name: "首页", kind: null, fingerprints: ["fp-home"], deepLink: null, isHome: true, lastVerifiedVersion: null },
        { id: "search", name: "搜索页", kind: "search", fingerprints: ["fp-search"], deepLink: null, isHome: false, lastVerifiedVersion: null },
      ],
      edges: [{ id: "e1", from: "home", to: "search", action: { primitive: "act.tap", args: {}, target: { text: "搜索" } } }],
    },
    { source: "exploration", runId: null, judged: "dual_judge" },
    clock,
  );
  return k;
}

const pressEnter: Planner = {
  async next() {
    return {
      kind: "act",
      action: { primitive: "act.key", channel: "L0", args: { key: "ENTER" }, target: null, targetKey: null, inverse: null, intent: { content: "露营装备", target: "search", location: APP } },
    };
  },
};

function deps(phone: SearchPhone, extra: Partial<LoopDeps> = {}): LoopDeps {
  const writer = new TrajectoryWriter({ root, now: () => clock++, fsync: false });
  return {
    writer,
    gateway: new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 50 }), phone),
    rulebook: new RuleBook(),
    pending: TrajectoryPendingActions.load(root, writer),
    observer: phone,
    planner: pressEnter,
    notifier: { leak: async () => true },
    now: () => clock,
    newId: () => "pa-1",
    autonomy: null,
    socialQuotaRemaining: 0,
    ...extra,
  };
}

const task = (runId: string): TaskSpec => ({
  runId,
  scope: ACC,
  deviceId: "dev-1",
  trigger: "user",
  mode: "execution",
  taskText: "搜索露营装备",
  subgoals: [{ id: "submit", description: "提交搜索", acceptanceRules: ["进入结果页"], accept: (o) => o.activity === "results" }],
});

describe("知识接入运行循环", () => {
  test("没有知识：页面类型未知，回车按发送处理，转草稿", async () => {
    const r = await runTask(deps(new SearchPhone()), task("k0"));
    assert.equal(r.outcome, "partial");
    assert.equal(r.reason, "awaiting_confirmation");
  });

  test("有知识：页面被标注为搜索页，回车按搜索放行；轨迹记下匹配到的节点", async () => {
    const r = await runTask(deps(new SearchPhone(), { pages: knowledge() }), task("k1"));
    assert.equal(r.outcome, "success");
    const events = readRun(root, ACC, "k1").events;
    const gd = events.find((e) => e.type === "GuardDecided");
    assert.ok(gd && gd.type === "GuardDecided");
    assert.deepEqual(gd.payload.matched_rules, ["c-enter-search"]);
    const obs = events.find((e) => e.type === "ObservationTaken");
    assert.ok(obs && obs.type === "ObservationTaken");
    assert.equal(obs.payload.node_id, "search");
  });

  test("导航知识来自页面图：从首页到搜索页的路径", () => {
    const nav = navigationFrom(knowledge());
    assert.deepEqual(nav.pathFromHome("fp-search"), [{ primitive: "act.tap", channel: "L1", args: {}, target: { text: "搜索" }, targetKey: null, inverse: null }]);
    assert.equal(nav.deepLinkFor("fp-search"), null);
    assert.equal(nav.pathFromHome("fp-unknown"), null);
  });
});

describe("相似匹配只能收紧守卫", () => {
  const sk = Array.from({ length: 30 }, (_, i) => i);
  const near = [...sk.slice(0, 29), 999];

  function store(kind: "search" | "chat"): KnowledgeStore {
    const k = KnowledgeStore.open(join(root, `knowledge-${kind}`));
    k.admit(
      { app: APP, nodes: [{ id: "p", name: "页", kind, fingerprints: ["fp-known"], deepLink: null, isHome: false, lastVerifiedVersion: null, activity: "search", sketches: { "fp-known": sk } }] },
      { source: "exploration", runId: null, judged: "dual_judge" },
      clock,
    );
    return k;
  }

  /** 搜索页的另一个状态：指纹不同，骨架相似。 */
  class VariantPhone extends SearchPhone {
    override async observe(): Promise<Observation> {
      const o = await super.observe();
      return this.page === "search" ? { ...o, fingerprint: "fp-variant", sketch: near } : o;
    }
  }

  test("相似匹配到搜索页：不采用“搜索页”（会放宽判定），回车仍按发送处理", async () => {
    const r = await runTask(deps(new VariantPhone(), { pages: store("search") }), task("s1"));
    assert.equal(r.outcome, "partial");
    const obs = readRun(root, ACC, "s1").events.find((e) => e.type === "ObservationTaken");
    assert.ok(obs && obs.type === "ObservationTaken");
    assert.equal(obs.payload.node_id, "p", "节点照样识别出来，只是不放宽");
  });

  test("相似匹配到聊天页：采用“聊天页”（会收紧判定）", async () => {
    const k = store("chat");
    const m = k.lookup(APP, "fp-variant", near, "search");
    assert.equal(m?.matchedBy, "similar");
    assert.equal(m?.kind, "chat");
  });
});
