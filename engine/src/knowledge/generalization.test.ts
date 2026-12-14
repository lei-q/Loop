import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Playbook, PlaybookStep } from "./playbook.ts";
import { clusterSteps, stepSignature } from "./generalization.ts";

/**
 * 跨 app 同义步骤聚类（P3-4）：**只报告，不合并**。
 * 目的是看不同 app 里有没有同一种「一步干一件事」的写法，供人判断值不值得抽公共技能；
 * 一旦自动合并，两个 app 的差异会被抹平，出问题也查不出来。
 */

const step = (text: string, primitive = "act.tap"): PlaybookStep => ({
  from: "n1",
  action: { primitive, args: {}, target: text ? { text } : null },
  to: "n2",
});

function playbook(app: string, id: string, steps: PlaybookStep[], template = "任务"): Playbook {
  return { id, app, template, steps, outcomes: [], invalid: false };
}

describe("步骤签名", () => {
  test("同一动作、同一控件：签名相同", () => {
    assert.equal(stepSignature(step("搜索")), stepSignature(step(" 搜索 ")));
  });

  test("常见同义词归一：搜索/search、设置/settings", () => {
    assert.equal(stepSignature(step("搜索")), stepSignature(step("search")));
    assert.equal(stepSignature(step("设置")), stepSignature(step("Settings")));
  });

  test("不同动作或不同控件：签名不同", () => {
    assert.notEqual(stepSignature(step("搜索")), stepSignature(step("发布")));
    assert.notEqual(stepSignature(step("搜索", "act.tap")), stepSignature(step("搜索", "act.longPress")));
  });
});

describe("跨 app 聚类", () => {
  test("同一个步骤出现在两个 app：成一个候选", () => {
    const clusters = clusterSteps([
      playbook("com.a", "pb-a", [step("搜索"), step("我的")]),
      playbook("com.b", "pb-b", [step("搜索")]),
    ]);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0]!.label, "搜索");
    assert.deepEqual(clusters[0]!.apps.sort(), ["com.a", "com.b"]);
    assert.equal(clusters[0]!.members.length, 2);
  });

  test("只在一个 app 里出现：不进报告（没有跨 app 证据）", () => {
    const clusters = clusterSteps([playbook("com.a", "pb-a", [step("搜索"), step("我的")])]);
    assert.deepEqual(clusters, []);
  });

  test("同义词按归一后的签名聚类", () => {
    const clusters = clusterSteps([playbook("com.a", "pb-a", [step("搜索")]), playbook("com.b", "pb-b", [step("Search")])]);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0]!.members.length, 2);
  });

  test("排序：覆盖 app 多的在前，其次成员多的", () => {
    const clusters = clusterSteps([
      playbook("com.a", "pb-a", [step("搜索"), step("设置")]),
      playbook("com.b", "pb-b", [step("搜索")]),
      playbook("com.c", "pb-c", [step("搜索"), step("设置")]),
    ]);
    assert.deepEqual(clusters.map((c) => c.label), ["搜索", "设置"]);
  });

  test("报告里带出处：哪个 app、哪条流程、第几步", () => {
    const clusters = clusterSteps([
      playbook("com.a", "pb-a", [step("搜索")], "在 A 里搜东西"),
      playbook("com.b", "pb-b", [step("搜索")], "在 B 里搜东西"),
    ]);
    assert.deepEqual(clusters[0]!.members[0], { app: "com.a", playbookId: "pb-a", template: "在 A 里搜东西", step: 1, target: "搜索" });
  });

  test("无效流程不参与", () => {
    const bad = { ...playbook("com.b", "pb-b", [step("搜索")]), invalid: true };
    assert.deepEqual(clusterSteps([playbook("com.a", "pb-a", [step("搜索")]), bad]), []);
  });
});
