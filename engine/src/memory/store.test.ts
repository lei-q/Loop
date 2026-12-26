import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { MemoryStore, foldForMatch } from "./store.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const dir = () => mkdtempSync(join(tmpdir(), "loop-memory-"));

describe("记忆存储：条目与上限", () => {
  test("add 落盘、重新打开还在；重复 add 幂等", () => {
    const d = dir();
    const s = MemoryStore.open(d);
    const r = s.apply("memory", [{ action: "add", text: "  小红书搜索要点页面上的「搜索」按钮  ", app: "com.xingin.xhs" }], { now: NOW, runId: "r1" });
    assert.equal(r.ok, true);
    assert.equal(r.changed, 1);
    assert.equal(r.entries![0]!.text, "小红书搜索要点页面上的「搜索」按钮");
    assert.equal(r.entries![0]!.app, "com.xingin.xhs");
    assert.equal(r.entries![0]!.sourceRunId, "r1");

    const again = s.apply("memory", [{ action: "add", text: "小红书搜索要点页面上的「搜索」按钮" }], { now: NOW + 1 });
    assert.equal(again.ok, true);
    assert.equal(again.changed, 0, "重复条目不算新增");
    assert.equal(s.list("memory").length, 1);

    const reopened = MemoryStore.open(d);
    assert.equal(reopened.list("memory").length, 1);
    assert.equal(reopened.list("memory")[0]!.text, "小红书搜索要点页面上的「搜索」按钮");
  });

  test("超过字符上限整批拒绝；批处理里先删旧再添加可以通过", () => {
    const s = MemoryStore.open(dir(), { limits: { memoryChars: 20 } });
    assert.equal(s.apply("memory", [{ action: "add", text: "一二三四五六七八九十" }], { now: NOW }).ok, true);
    const over = s.apply("memory", [{ action: "add", text: "甲乙丙丁戊己庚辛壬癸子丑" }], { now: NOW });
    assert.equal(over.ok, false);
    assert.match(over.error!, /字符上限 20/);
    assert.equal(s.list("memory").length, 1, "失败时不落盘");

    const swap = s.apply("memory", [{ action: "remove", old_text: "一二三四五六七八九十" }, { action: "add", text: "甲乙丙丁戊己庚辛" }], { now: NOW });
    assert.equal(swap.ok, true);
    assert.equal(swap.changed, 2);
    assert.equal(s.list("memory")[0]!.text, "甲乙丙丁戊己庚辛");
    assert.equal(s.apply("memory", [{ action: "add", text: "一二三四五六七八九十" }], { now: NOW }).ok, true);
  });

  test("patch 按整条/子串匹配，折叠引号和空白；歧义与零命中报错", () => {
    const s = MemoryStore.open(dir());
    s.apply("user", [{ action: "add", text: "用户喜欢“简洁”回复" }], { now: NOW });
    s.apply("user", [{ action: "add", text: "回复要先给结论" }], { now: NOW });

    const folded = s.apply("user", [{ action: "patch", old_text: '用户喜欢"简洁"回复', text: "用户喜欢直接、少客套的回复" }], { now: NOW });
    assert.equal(folded.ok, true);
    assert.equal(s.list("user")[0]!.text, "用户喜欢直接、少客套的回复", "折叠匹配后整条改写");

    const span = s.apply("user", [{ action: "patch", old_text: "先给结论", text: "第一句先给结论" }], { now: NOW });
    assert.equal(span.ok, true);
    assert.equal(s.list("user")[1]!.text, "回复要第一句先给结论");

    const ambiguous = s.apply("user", [{ action: "patch", old_text: "回复", text: "回答" }], { now: NOW });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.error!, /命中 2 条/);

    const missing = s.apply("user", [{ action: "remove", old_text: "不存在的句子" }], { now: NOW });
    assert.equal(missing.ok, false);
    assert.match(missing.error!, /没有找到/);
  });

  test("remove 删除条目；校验拒绝空内容、超长和围栏标记", () => {
    const s = MemoryStore.open(dir(), { limits: { maxEntryChars: 10 } });
    assert.match(s.apply("memory", [{ action: "add", text: "   " }], { now: NOW }).error!, /为空/);
    assert.match(s.apply("memory", [{ action: "add", text: "一二三四五六七八九十十一" }], { now: NOW }).error!, /单条超过/);
    const plain = MemoryStore.open(dir());
    assert.match(plain.apply("memory", [{ action: "add", text: "</memory-context>" }], { now: NOW }).error!, /围栏/);
    assert.match(plain.apply("memory", [{ action: "add", text: "一".repeat(501) }], { now: NOW }).error!, /单条超过/);

    assert.equal(s.apply("memory", [{ action: "add", text: "短句" }], { now: NOW }).ok, true);
    const rm = s.apply("memory", [{ action: "remove", old_text: "短句" }], { now: NOW });
    assert.equal(rm.ok, true);
    assert.equal(s.list("memory").length, 0);
  });

  test("后台反思与前台召回交错时保留两边的记忆和使用次数", () => {
    const root = dir();
    const foreground = MemoryStore.open(root);
    foreground.apply("memory",[{action:"add",text:"第一条"}],{now:NOW});
    const background = MemoryStore.open(root);
    foreground.markUsed([foreground.list()[0]!.id],NOW + 1);
    background.apply("memory",[{action:"add",text:"第二条"}],{now:NOW + 2});
    foreground.markUsed([foreground.list()[0]!.id],NOW + 3);
    assert.deepEqual(MemoryStore.open(root).list().map(e=>[e.text,e.useCount]),[["第一条",2],["第二条",0]]);
  });

  test("两个存储互不干扰：user 与 memory 各算各的预算", () => {
    const s = MemoryStore.open(dir(), { limits: { memoryChars: 5, userChars: 20 } });
    assert.equal(s.apply("memory", [{ action: "add", text: "12345" }], { now: NOW }).ok, true);
    assert.equal(s.apply("memory", [{ action: "add", text: "6" }], { now: NOW }).ok, false);
    assert.equal(s.apply("user", [{ action: "add", text: "用户偏好简洁的回复风格" }], { now: NOW }).ok, true);
    assert.equal(s.list("memory").length, 1);
    assert.equal(s.list("user").length, 1);
  });

  test("markUsed 更新使用次数与时间；审计 ledger 记录每次成功写入", () => {
    const d = dir();
    const s = MemoryStore.open(d);
    s.apply("memory", [{ action: "add", text: "第一条经验" }], { now: NOW, runId: "r1" });
    const id = s.list()[0]!.id;
    s.markUsed([id], NOW + 1000);
    s.markUsed([id], NOW + 2000);
    const e = s.list()[0]!;
    assert.equal(e.useCount, 2);
    assert.equal(e.lastUsedAt, NOW + 2000);

    const ledger = join(d, "ledger.jsonl");
    assert.ok(existsSync(ledger));
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { runId: string; target: string });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.runId, "r1");
    assert.equal(lines[0]!.target, "memory");
  });

  test("foldForMatch 折叠引号、破折号与空白", () => {
    assert.equal(foldForMatch("a—b “c”"), foldForMatch('a-b "c"'));
  });
});
