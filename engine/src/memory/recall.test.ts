import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { HistoryIndex } from "./history.ts";
import { MEMORY_FENCE_CLOSE, MEMORY_FENCE_OPEN, buildMemoryBlock, scoreMemory } from "./recall.ts";
import { MemoryStore } from "./store.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const dir = () => mkdtempSync(join(tmpdir(), "loop-recall-"));

describe("记忆召回", () => {
  test("空存储与无历史：返回空块", () => {
    const store = MemoryStore.open(dir());
    const r = buildMemoryBlock({ store, query: { taskText: "搜索“露营”", now: NOW } });
    assert.deepEqual(r, { block: "", entryIds: [], count: 0, historyRunIds: [] });
  });

  test("按 app 与任务词排序，围栏包住，含两个存储标题和历史行", () => {
    const d = dir();
    const store = MemoryStore.open(d);
    store.apply("memory", [{ action: "add", text: "小红书搜索要点页面上的「搜索」按钮", app: "com.xingin.xhs" }], { now: NOW });
    store.apply("memory", [{ action: "add", text: "抖音上滑看下一条", app: "com.ss.android.ugc.aweme" }], { now: NOW });
    store.apply("user", [{ action: "add", text: "用户喜欢简洁的回复" }], { now: NOW });
    const history = HistoryIndex.open(d);
    history.add({ runId: "h1", at: NOW - 1000, app: "com.xingin.xhs", taskText: "在小红书搜索“露营装备”", outcome: "success", summary: "找到 20 条笔记" });

    const r = buildMemoryBlock({ store, history, query: { app: "com.xingin.xhs", taskText: "在小红书搜索“露营”", now: NOW } });
    assert.ok(r.block.startsWith(MEMORY_FENCE_OPEN));
    assert.ok(r.block.endsWith(MEMORY_FENCE_CLOSE));
    assert.match(r.block, /MEMORY \(your personal notes\):/);
    assert.match(r.block, /USER PROFILE \(who the user is\):/);
    assert.match(r.block, /RECENT RUNS/);
    assert.ok(r.block.indexOf("小红书搜索要点") < r.block.indexOf("抖音上滑"), "相关条目排在前面");
    assert.ok(r.block.includes("露营装备"));
    assert.equal(r.entryIds.length, 3);
    assert.equal(r.count, 4);
    assert.deepEqual(r.historyRunIds, ["h1"]);
  });

  test("预算装不下时跳过长条目，后面的短条目仍能装入", () => {
    const store = MemoryStore.open(dir());
    store.apply("memory", [{ action: "add", text: "很短" }], { now: NOW });
    store.apply("memory", [{ action: "add", text: "普通经验" }], { now: NOW });
    store.apply(
      "memory",
      [{ action: "add", text: "这是一条很长很长的记忆条目，占了非常多的字符预算，不该在短预算里出现，它只是用来撑爆预算的", pinned: true }],
      { now: NOW },
    );
    const r = buildMemoryBlock({ store, query: { taskText: "无关", now: NOW, budgetChars: 110 } });
    assert.ok(r.block.length <= 110, `块长度应不超过预算：${r.block.length}`);
    assert.equal(r.count, 2);
    assert.match(r.block, /置顶|很短/);
    assert.match(r.block, /很短/);
    assert.ok(!r.block.includes("撑爆预算"), "超预算的长条目被跳过");
  });

  test("预算够时两个存储都写入；预算不够时一块都不写", () => {
    const store = MemoryStore.open(dir());
    store.apply("user", [{ action: "add", text: "用户偏好：" + "简洁".repeat(30) }], { now: NOW });
    const big = buildMemoryBlock({ store, query: { taskText: "无关", now: NOW } });
    assert.match(big.block, /USER PROFILE/);
    const tiny = buildMemoryBlock({ store, query: { taskText: "无关", now: NOW, budgetChars: 60 } });
    assert.equal(tiny.block, "");
    assert.equal(tiny.count, 0);
  });

  test("冻结：召回之后存储再变化，已返回的块不变", () => {
    const d = dir();
    const store = MemoryStore.open(d);
    store.apply("memory", [{ action: "add", text: "第一条经验" }], { now: NOW });
    const r = buildMemoryBlock({ store, query: { taskText: "经验", now: NOW } });
    const before = r.block;
    store.apply("memory", [{ action: "add", text: "后来写入的经验" }], { now: NOW + 1 });
    assert.equal(r.block, before);
    assert.ok(!r.block.includes("后来写入"));
  });

  test("scoreMemory：app 匹配与词项重叠加分", () => {
    const e = { id: "1", target: "memory" as const, text: "小红书搜索笔记", app: "com.xingin.xhs", pinned: false, sourceRunId: null, createdAt: NOW, lastUsedAt: null, useCount: 0 };
    const q = new Set(["小红", "搜索"]);
    assert.ok(scoreMemory(e, q, "com.xingin.xhs") > scoreMemory(e, q, null));
  });
});
