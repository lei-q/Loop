import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUiTree, screenElements } from "../device/ui-tree.ts";
import { parseDecision, toStep } from "../models/planner.ts";
import type { Observation, PlannerView } from "./loop.ts";
import { ScrollSequence, swipePixels } from "./scroll.ts";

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
