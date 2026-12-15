import assert from "node:assert/strict";
import { test } from "node:test";
import { criteriaFor } from "./completion-criteria.ts";

test("前三条评论不能用一个单行摘要交差", () => {
  const c = criteriaFor("把前 3 条评论读给我");
  assert.ok(c.check("1）甲；2）乙；3）丙", { trail: [], textsNow: [] }));
});

test("前 N 篇：拒绝缺字段、重复卡片、标题截断、错序和空行凑数，允许零赞和万位单位", () => {
  const c = criteriaFor("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我");
  const check = (line: string) => c.check(`1. 山｜甲｜0\n${line}`, { trail: [], textsNow: [] });
  for (const bad of ["", "2. 水｜乙", "2. 水｜未知｜1", "2. 山｜甲｜1", "2. 水…｜乙｜23", "3. 水｜乙｜1万", "2. 水｜乙｜约有许多"]) {
    assert.ok(check(bad), bad);
  }
  assert.equal(check("2. 水｜乙｜1.2万"), null);
});

test("不改变搜索词、互动任务、普通计数和单个视频阅读的验收", () => {
  for (const text of ["搜「前三条评论」", "回复前三条评论", "给前三条评论点赞", "前3条评论一共有几个赞", "把第一个视频的标题读给我"]) {
    assert.ok(!criteriaFor(text).rules.some((r) => r.includes("逐条") || r.includes("单独一行")), text);
  }
});
