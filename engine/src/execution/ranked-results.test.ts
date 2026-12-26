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

import { RankedResults, rankedRequest } from "./ranked-results.ts";
import type { Observation } from "./loop.ts";

const observation = (rows: { title: string; author: string; likes: string }[], withQuery = true): Observation =>
  ({
    package: "com.xingin.xhs",
    activity: "SearchResultActivity",
    fingerprint: null,
    texts: rows.flatMap((r) => [r.title, r.author]),
    inputFocused: false,
    composerText: null,
    pageKind: null,
    elements: withQuery ? [{ text: "露营", desc: "", clickable: false, editable: false, focused: false, bounds: [0, 10, 100, 50] }] : [],
    screen: { width: 1440, height: 2560 },
    rankedScreen: { kind: "笔记", rows },
  }) as Observation;

test("屏幕上只有「赞」没有数字时，补录 0 不算证据", () => {
  const request = rankedRequest("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我")!;
  const r = new RankedResults(request);
  r.observe(observation([
    { title: "山", author: "甲", likes: "" },
    { title: "水", author: "乙", likes: "0" },
  ]));
  r.supplement([{ index: 1, likes: "0" }, { index: 2, likes: "0" }]);
  const lines = r.progress.split("\n");
  assert.match(lines[0]!, /缺点赞数/);
  assert.match(lines[1]!, / · 0$/);
  assert.equal(r.evidence, null);
  // 非零数可以从截图补录；补全后才有证据。
  r.supplement([{ index: 1, likes: "1.2万" }]);
  assert.match(r.progress.split("\n")[0]!, /1\.2万/);
  assert.ok(r.evidence);
});

test("滚动后搜索框不在屏上，仍继续按首见顺序收条目", () => {
  const request = rankedRequest("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我")!;
  const r = new RankedResults(request);
  r.observe(observation([{ title: "山", author: "甲", likes: "1" }]));
  // 滚动后搜索框滚出屏幕：同一页面的新条目仍要收集，不能整屏丢掉。
  r.observe(observation([{ title: "水", author: "乙", likes: "2" }], false), "act.swipe");
  assert.equal(r.progress.split("\n").length, 2);
  assert.ok(r.evidence);
});

test("作者名里的竖线不当字段分隔符，补录后证据完整", () => {
  const request = rankedRequest("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我")!;
  const r = new RankedResults(request);
  r.observe(observation([
    { title: "山", author: "", likes: "" },
    { title: "水", author: "", likes: "" },
  ]));
  r.supplement([{ index: 1, author: "李不忙｜入山野", likes: "60" }, { index: 2, author: "乙", likes: "1" }]);
  const evidence = r.evidence!;
  assert.match(evidence, /山 · 李不忙｜入山野 · 60/);
  assert.match(evidence, /水 · 乙 · 1/);
});

test("列表卡片缺点赞时，详情页明确显示的点赞数可以补上", () => {
  const request = rankedRequest("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我")!;
  const r = new RankedResults(request);
  r.observe(observation([
    { title: "山谷露营", author: "甲", likes: "" },
    { title: "水边营地", author: "乙", likes: "1" },
  ]), undefined, 2);
  const detail = {
    package: "com.xingin.xhs",
    activity: "com.xingin.matrix.notedetail.NoteDetailActivity",
    fingerprint: null,
    texts: ["山谷露营", "甲", "点赞 0"],
    inputFocused: false,
    composerText: null,
    pageKind: null,
    elements: [],
    screen: { width: 1440, height: 2560 },
  } as Observation;
  r.observe(detail, "act.tap", 15);
  assert.deepEqual(r.sources, [{title:2,author:2,likes:15},{title:2,author:2,likes:2}]);
  assert.match(r.progress, /山谷露营 · 甲 · 0/);
  assert.ok(r.evidence);
});

test("详情页标题被截断时也能匹配到对应行并补点赞", () => {
  const request = rankedRequest("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我")!;
  const r = new RankedResults(request);
  r.observe(observation([
    { title: "这露营装备够了吗？ #公园微野餐 #一起去露营", author: "jane", likes: "" },
    { title: "另一篇笔记", author: "乙", likes: "1" },
  ]));
  const detail = {
    package: "com.xingin.xhs",
    activity: "com.xingin.matrix.notedetail.NoteDetailActivity",
    fingerprint: null,
    texts: ["这露营装备够了吗？", "jane", "点赞 0"],
    inputFocused: false,
    composerText: null,
    pageKind: null,
    elements: [],
    screen: { width: 1440, height: 2560 },
  } as Observation;
  r.observe(detail);
  assert.match(r.progress, /这露营装备够了吗？ #公园微野餐 #一起去露营 · jane · 0/);
  assert.ok(r.evidence);
});

test("驳回时点名缺哪几行、缺什么字段", () => {
  const request = rankedRequest("搜「露营」，把前两篇笔记的标题、作者、点赞数整理给我")!;
  const r = new RankedResults(request);
  r.observe(observation([
    { title: "山谷露营", author: "", likes: "" },
    { title: "水边营地", author: "乙", likes: "1" },
  ]));
  assert.match(r.hint, /第 1 行「山谷露营」缺作者和点赞/);
  assert.doesNotMatch(r.hint, /第 2 行/);
});
