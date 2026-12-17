import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { HistoryIndex, clipText, terms } from "./history.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const dir = () => mkdtempSync(join(tmpdir(), "loop-history-"));

describe("历史索引", () => {
  test("terms 抽词：拉丁词与中文双字", () => {
    const t = terms("在小红书搜索露营装备 xhs");
    assert.ok(t.has("小红"));
    assert.ok(t.has("红书"));
    assert.ok(t.has("露营"));
    assert.ok(t.has("xhs"));
    assert.ok(!t.has("小"));
  });

  test("search 按词项重叠排序、同 app 加分、limit 与摘要截断", () => {
    const h = HistoryIndex.open(dir());
    h.add({ runId: "r1", at: NOW - 3000, app: "com.xingin.xhs", taskText: "在小红书搜索“露营装备”", outcome: "success", summary: "找到 20 条笔记" });
    h.add({ runId: "r2", at: NOW - 2000, app: "com.xingin.xhs", taskText: "在小红书查看收藏", outcome: "success", summary: "收藏 12 条" });
    h.add({ runId: "r3", at: NOW - 1000, app: "com.ss.android.ugc.aweme", taskText: "在抖音搜索露营", outcome: "fail", summary: "页面没有加载出来" });

    const hits = h.search("在小红书搜索露营", { app: "com.xingin.xhs", limit: 2, maxChars: 5 });
    assert.equal(hits.length, 2);
    assert.equal(hits[0]!.runId, "r1");
    assert.equal(hits[1]!.runId, "r2");
    assert.equal(hits[0]!.summary, "找到 20…");
    assert.equal(hits[0]!.summary.length, 6);

    const appBoost = h.search("露营", { app: "com.ss.android.ugc.aweme", limit: 3 });
    assert.equal(appBoost[0]!.runId, "r3");
    assert.deepEqual(h.search("完全无关的查询词", { limit: 3 }), []);
  });

  test("同 runId 覆盖、重新打开还在、after 时间窗过滤", () => {
    const d = dir();
    const h = HistoryIndex.open(d);
    h.add({ runId: "r1", at: NOW - 5000, app: "a", taskText: "旧任务", outcome: "fail", summary: "旧摘要" });
    h.add({ runId: "r1", at: NOW, app: "a", taskText: "新任务", outcome: "success", summary: "新摘要" });
    assert.equal(h.all().length, 1);
    assert.equal(h.all()[0]!.taskText, "新任务");

    const reopened = HistoryIndex.open(d);
    assert.equal(reopened.all().length, 1);
    assert.equal(reopened.search("新任务", { after: NOW - 1 })[0]!.runId, "r1");
    assert.deepEqual(reopened.search("新任务", { after: NOW + 1 }), []);
  });

  test("clipText 压缩空白并截断", () => {
    assert.equal(clipText("  多个   空白\n和一个很长的句子  ", 4), "多个 空…");
  });
});
