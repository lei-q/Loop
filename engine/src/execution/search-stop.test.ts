import { test } from "node:test";
import assert from "node:assert/strict";
import { searchComplete, searchStep, searchStop } from "./search-stop.ts";
import type { Observation } from "./loop.ts";
import type { TrailStep } from "./completion-criteria.ts";

const dy = "com.ss.android.ugc.aweme";
const xhs = "com.xingin.xhs";

test("只匹配完整搜索指令，保留额外要求和引号里的动词", () => {
  assert.equal(searchStop("在抖音搜猫咪", dy)?.keyword, "猫咪");
  assert.equal(searchStop("打开小红书，搜「咖啡」，停在搜索结果页，不要点开任何笔记", xhs)?.keyword, "咖啡");
  assert.equal(searchStop("小红书搜「如何打开咖啡机」", xhs)?.keyword, "如何打开咖啡机");
  for (const text of ["不要在抖音搜猫咪", "在抖音搜猫咪再打开第一条", "去抖音搜猫咪，整理标题", "在抖音搜狗狗吗？", "在小红书搜咖啡", "在抖音搜猫咪然后点赞"]) {
    assert.equal(searchStop(text, dy), undefined, text);
  }
});

test("结果页可保留输入焦点，搜索历史、无卡片和漏输入均不算完成", () => {
  const request = searchStop("打开抖音，在搜索框输入「狗狗」并搜索，最后让手机停在「狗狗」的搜索结果页，不要点开任何视频", dy)!;
  assert.equal(request.requireInput, true);
  const frame: Observation = {
    package: dy, activity: ".SearchResultActivity", inputFocused: true, composerText: "狗狗", fingerprint: "f",
    pageKind: null, screen: { width: 720, height: 1280 }, texts: ["狗狗", "综合"],
    elements: [
      { text: "狗狗", desc: "", bounds: [50, 40, 550, 100], editable: true, focused: true, clickable: true },
      { text: "综合", desc: "", bounds: [50, 125, 100, 158], editable: false, focused: false, clickable: false, selected: true },
    ],
    rankedScreen: { kind: "视频", rows: [{ title: "标题", author: "", likes: "" }] },
  };
  const typed: TrailStep = { primitive: "act.input", label: null, args: { text: "狗狗" }, ok: true, screenChanged: true, textsAfter: [] };
  const tap = { ...typed, primitive: "act.tap", label: "搜索", args: {} };
  assert.equal(searchComplete(request, frame, [tap]), false);
  assert.equal(searchComplete(request, frame, [typed, tap]), true);
  const simple = searchStop("在抖音搜狗狗", dy)!;
  assert.equal(searchComplete(simple, frame, []), true, "同词已在结果页可直接核验");
  assert.equal(searchComplete(simple, frame, [typed]), false, "输入后仍有旧卡片，尚未搜索");
  const history = [{ ...typed, primitive: "act.clear_input" }, { ...tap, label: "狗狗" }];
  assert.equal(searchComplete(simple, frame, history), true);
  assert.equal(searchComplete(request, frame, history), false);
  assert.equal(searchComplete(simple, { ...frame, popupDismiss: { x: 50, y: 50, button: "取消", why: "弹窗" } }, []), false);
  const editor: Observation = { ...frame, rankedScreen: undefined, elements: [...frame.elements!,
    { ...frame.elements![1]!, text: "搜索", bounds: [580, 40, 680, 100] }] };
  assert.equal(searchStep(request, editor, [typed], true)?.args.searchSubmit, true);
  assert.equal(searchStep(request, editor, [typed, tap, { ...tap, primitive: "act.wait" }], true), undefined);
  assert.equal(searchComplete(request, { ...frame, rankedScreen: undefined }, [typed, tap]), false);
  const single: Observation = { ...frame, rankedScreen: undefined, elements: [...frame.elements!,
    { ...frame.elements![1]!, resourceId: "app:id/tv_user_name", text: "作者", bounds: [60, 240, 320, 300] },
    { ...frame.elements![1]!, resourceId: "app:id/tv_desc", text: "标题", bounds: [60, 340, 640, 460] },
  ] };
  assert.equal(searchComplete(request, single, [typed, tap]), true);
  assert.equal(searchComplete(request, { ...frame, composerText: "其他" }, [typed, tap]), false);
  assert.equal(searchStep(request, frame, [typed, tap], true), undefined);
});
