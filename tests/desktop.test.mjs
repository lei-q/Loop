import test from "node:test";
import assert from "node:assert/strict";
import {
  canFold,
  hoverDelay,
  leaveDelay,
  movePanel,
  readLayout,
  reserveTab,
  resize,
  restore,
  screenFor,
  tabBounds,
} from "../src/loop/desktop/layout.ts";
import { phaseFor, utterance } from "../src/loop/desktop/model.ts";

const main = { name: "main", x: 0, y: 20, width: 1920, height: 1020, scale: 1 };
const left = { name: "left", x: -2560, y: -60, width: 2560, height: 1400, scale: 1.5 };
const areas = [main, left];
const start = restore("phone", null, areas, main);
const grab = { x: 80, y: 30 };

test("four magnetic edges, a real tab within the monitor, and no collapse while busy", () => {
  const positions = [
    ["left", 82, 180],
    ["right", 1920 - start.width + 80 - 14, 180],
    ["top", 670, 55],
    ["bottom", 670, 1040 - start.height + 28],
  ];
  for (const [side, x, y] of positions) {
    const l = movePanel("phone", start, grab, { x, y }, main, true);
    assert.equal(l.side, side);
    const tab = tabBounds(l);
    assert.equal(tab.width * tab.height, 18 * 86);
    assert.ok(tab.x >= 0 && tab.y >= 20 && tab.x + tab.width <= 1920 && tab.y + tab.height <= 1040);
    assert.ok(canFold(l, false, false));
    assert.equal(canFold(l, true, false), false);
    assert.equal(canFold(l, false, true), false);
    assert.equal(movePanel("phone", l, grab, { x: 610, y: 150 }, main, true).side, null);
  }
  assert.equal(hoverDelay, 300);
  assert.equal(leaveDelay, 800);
});
test("moving through a monitor seam scales with the destination and remembers the location", () => {
  const point = { x: -1400, y: 68 };
  assert.equal(screenFor(point, areas, main), left);
  const l = movePanel("phone", start, grab, point, left, true);
  assert.equal(l.width, 498);
  assert.equal(l.height, 1245);
  assert.equal(l.x, -1520);
  const saved = readLayout(JSON.stringify({ ...l, pinned: false }));
  assert.deepEqual(restore("phone", saved, areas, main), saved);
  const back = restore("phone", saved, [main], main);
  assert.ok(back.x >= 0 && back.y >= 20 && back.width === 332 && back.height === 830);
  assert.equal(back.pinned, false);
  assert.equal(readLayout("{}"), null);
  assert.equal(readLayout("{bad"), null);
});
test("dragging a tab detaches even at a seam, and sidebar does not snap vertically by accident", () => {
  assert.equal(movePanel("phone", start, grab, { x: 12, y: 231 }, main, false).side, null);
  const sidebar = restore("sidebar", null, areas, main);
  assert.equal(movePanel("sidebar", sidebar, grab, { x: 808, y: 12 }, main, true).side, null);
});
test("resizing stays within each work area, and phone and life keep their aspect ratios", () => {
  for (const panel of ["chat", "tasks", "todo", "orb", "sidebar", "capsule", "phone"]) {
    const l = restore(panel, null, areas, left);
    const next = resize(panel, l, "se", 1200, 1300);
    assert.ok(next.x >= left.x && next.y >= left.y && next.x + next.width <= 0 && next.y + next.height <= 1340);
    if (panel === "orb") assert.equal(next.width, next.height);
    if (panel === "phone") assert.ok(Math.abs(next.width / next.height - 0.4) < 0.002);
  }
});
test("dictation never sends without explicit hands-free mode, wake word and terminator", () => {
  assert.deepEqual(utterance("Loop，看看评论，发送。", false), { type: "draft", text: "Loop，看看评论，发送。" });
  assert.equal(utterance("把这个发送", true).type, "ignore");
  assert.equal(utterance("Loop，先不要发送", true).type, "draft");
  assert.deepEqual(utterance("Loop，看看评论，发送。", true), { type: "send", text: "看看评论" });
  assert.equal(utterance("路普，看看评论", true).type, "draft");
  assert.equal(utterance("Loop，停止聆听", true).type, "stop");
});
test("life visuals reflect all seven states", () => {
  for (const [key, name] of Object.entries({
    sleeping: "sleep",
    listening: "listening",
    attention: "attention",
    pending: "thinking",
    running: "running",
    completed: "complete",
  })) {
    assert.equal(phaseFor({ [key]: true }), name);
  }
  assert.equal(phaseFor({}), "idle");
});

test("a tall phone at a corner prefers the grip edge, and handles do not overlap", () => {
  const l = movePanel("phone", start, grab, { x: 30, y: 370 }, main, true);
  assert.equal(l.side, "left");
  const reserved = [];
  for (let i = 0; i < 4; i++) {
    const next = reserveTab(l, reserved);
    assert.equal(next.y, l.y);
    for (const prev of reserved) assert.ok(Math.abs(tabBounds(next).y - tabBounds(prev).y) >= 90);
    reserved.push(next);
  }
});
