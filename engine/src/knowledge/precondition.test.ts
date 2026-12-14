import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PageGraph, type PageNode } from "./page-graph.ts";
import type { Playbook } from "./playbook.ts";
import { checkPrecondition } from "./precondition.ts";

/**
 * 前置核对（第 13 节的后续）：流程引用的页面还在不在、起点能不能认出来。
 * 过期检测是事后的（按时间），这里管的是「现在还能不能跑」——页面图重建、节点失效之后，
 * 硬重放只会得到一串走偏，不如提前判定不可用。
 */

const APP = "com.xingin.xhs";

function node(id: string, fingerprints: string[], over: Partial<PageNode> = {}): PageNode {
  return {
    id,
    name: id,
    kind: null,
    fingerprints,
    deepLink: null,
    isHome: false,
    invalid: false,
    lastVerifiedVersion: null,
    annotations: [],
    ...over,
  };
}

function playbook(from: string, to: string): Playbook {
  return {
    id: "pb-1",
    app: APP,
    template: "在小红书搜索“{参数}”",
    steps: [{ from, action: { primitive: "act.tap", args: {}, target: null }, to }],
    outcomes: [],
    invalid: false,
  };
}

function graph(nodes: PageNode[]): PageGraph {
  const g = new PageGraph(APP);
  for (const n of nodes) g.addNode(n);
  return g;
}

describe("前置核对", () => {
  test("页面都在、起点有指纹：可用", () => {
    const g = graph([node("n1", ["fp-1"]), node("n2", ["fp-2"])]);
    assert.deepEqual(checkPrecondition(playbook("n1", "n2"), g), { ok: true, problems: [] });
  });

  test("起点页已经不在页面图里：不可用", () => {
    const g = graph([node("n2", ["fp-2"])]);
    const r = checkPrecondition(playbook("n1", "n2"), g);
    assert.equal(r.ok, false);
    assert.match(r.problems.join("；"), /起点页 n1/);
  });

  test("中间引用的页面没了：不可用，并指出是哪一步", () => {
    const g = graph([node("n1", ["fp-1"])]);
    const r = checkPrecondition(playbook("n1", "n2"), g);
    assert.equal(r.ok, false);
    assert.match(r.problems.join("；"), /第 1 步.*n2/);
  });

  test("起点页没有指纹也没有骨架：认不出来，不可用", () => {
    const g = graph([node("n1", []), node("n2", ["fp-2"])]);
    const r = checkPrecondition(playbook("n1", "n2"), g);
    assert.equal(r.ok, false);
    assert.match(r.problems.join("；"), /认不出来|没有可识别/);
  });

  test("起点页被标失效：不可用", () => {
    const g = graph([node("n1", ["fp-1"], { invalid: true }), node("n2", ["fp-2"])]);
    const r = checkPrecondition(playbook("n1", "n2"), g);
    assert.equal(r.ok, false);
    assert.match(r.problems.join("；"), /失效/);
  });

  test("没有这个 app 的页面图：不可用", () => {
    const r = checkPrecondition(playbook("n1", "n2"), undefined);
    assert.equal(r.ok, false);
    assert.match(r.problems.join("；"), new RegExp(APP));
  });

  test("流程没有步骤：不可用", () => {
    const g = graph([node("n1", ["fp-1"])]);
    const pb = { ...playbook("n1", "n1"), steps: [] };
    assert.equal(checkPrecondition(pb, g).ok, false);
  });
});
