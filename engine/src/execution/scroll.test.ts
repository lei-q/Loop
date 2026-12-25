import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUiTree, screenElements } from "../device/ui-tree.ts";
import { parseDecision, toStep } from "../models/planner.ts";
import type { Observation, PlannerView } from "./loop.ts";
import { ScrollSequence, replaySwipe, swipePixels } from "./scroll.ts";
import { pageFeatures } from "./page-features.ts";

function panel(text: string): Observation {
  const nodes = parseUiTree(`<hierarchy><node bounds="[0,0][1440,2560]">
    <node text="配送费" bounds="[10,1200][200,1320]"/>
    <node scrollable="true" resource-id="app:id/list" bounds="[500,1000][1440,2560]">
      <node text="${text}" bounds="[550,1220][1100,1330]"/>
    </node></node></hierarchy>`);
  return {
    package: "app", activity: ".Panel", fingerprint: "fp", texts: [text], inputFocused: false,
    composerText: null, pageKind: null, screen: { width: 1440, height: 2560 }, elements: screenElements(nodes),
  };
}

test("半屏右栏滚动每次校验容器和目标，左栏同名文字不能终止查找", () => {
  const obs = panel("商品一");
  const decision = parseDecision('{"action":"scroll_until","element":1,"direction":"up","text":"配送费"}');
  assert.ok(typeof decision !== "string");
  let sequence: ScrollSequence | undefined;
  const first = toStep(decision, obs, obs.elements!, {} as PlannerView, s => { sequence = s });
  assert.ok(typeof first !== "string" && first.kind === "act");
  const { x1, y1, x2, y2 } = first.action.args;
  assert.ok(Number(x1) > 500 && x1 === x2 && Number(y2) > 1000 && Number(y1) < 1920 && Number(y1) > Number(y2));
  assert.ok(sequence);
  assert.ok("args" in sequence.next(panel("商品二")));
  assert.deepEqual(sequence.next(panel("配送费")), { reason: "目标已出现在容器内，请核对" });
  assert.ok("reason" in sequence.next(obs));
  assert.ok("reason" in sequence.next({ ...panel("商品三"), activity: ".Other" }));
});

test("横向分类保持在容器内，次数预算和重复内容都会终止", () => {
  const obs = panel("商品一");
  const row = swipePixels({ direction: "left" }, obs.screen, [220, 480, 1300, 580]);
  assert.ok(row && row.x1! > row.x2! && row.x2! > 220 && row.x1! < 1300 && row.y1 === 530 && row.y2 === 530);
  assert.equal(swipePixels({ direction: "up" }, obs.screen, [0, 2010, 1080, 2500]), null);
  const sequence = new ScrollSequence(obs, obs.elements![1]!, "目标", "up", 0.5, 1);
  assert.ok("args" in sequence.next(obs));
  assert.deepEqual(sequence.next(panel("商品二")), { reason: "已达到滚动次数上限" });
  assert.equal(typeof parseDecision('{"action":"scroll_until","maxSwipes":50}'), "string");
});

test("美团左右栏与底部面板按区域和资源 ID 跨分辨率重定位，容器失效不退化成整屏滑动", () => {
  const nodes = parseUiTree('<hierarchy><node bounds="[0,0][720,1280]">' +
    '<node scrollable="true" resource-id="app:id/list" bounds="[0,200][180,1024]"/>' +
    '<node scrollable="true" resource-id="app:id/list" bounds="[180,200][720,1024]"/>' +
    '<node scrollable="true" resource-id="app:id/detail" bounds="[0,600][720,1180]"/></node></hierarchy>');
  const elements = screenElements(nodes);
  const obs = { ...panel("商品"), package: "com.sankuai.meituan", screen: { width: 720, height: 1280 }, elements };
  assert.deepEqual(pageFeatures(obs)?.containers, ["bottom", "left", "right"]);
  const action = { containerDirection: "up", containerId: "app:id/list", region: "right", ratio: 0.6, layout: "portrait" };
  assert.equal(swipePixels(action, obs.screen), null, "只有旧版全屏换算时不能派发");
  const goods = replaySwipe(action, { ...obs, elements: elements.slice(0,2) });
  assert.deepEqual(goods?.container, [180,200,720,1024]);
  assert.ok(Number(goods?.x1) > 180);
  assert.equal(replaySwipe(action, obs), null, "底部面板遮挡了商品栏的手势");
  const detail = replaySwipe({ ...action, containerId: "app:id/detail", region: "bottom" }, { ...obs, elements: elements.slice(2) });
  assert.ok(Number(detail?.y2) > 600);
  assert.equal(replaySwipe(action, { ...obs, elements: [elements[0]!] }), null);
  assert.equal(replaySwipe(action, { ...obs, elements: [...elements, elements[1]!] }), null);
  assert.equal(replaySwipe(action, { ...obs, screen: { width: 1280, height: 720 } }), null);
  assert.equal(replaySwipe({ direction: "up", container: [180,200,720,1024] }, obs), null);
});
