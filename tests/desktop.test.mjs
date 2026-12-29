import test from "node:test";
import assert from "node:assert/strict";
import {
  canFold,
  fitPhone,
  hoverDelay,
  inPoints,
  leaveDelay,
  movePanel,
  readLayout,
  reserveTab,
  resize,
  restore,
  restorePhoneSize,
  screenFor,
  tabBounds,
} from "../src/loop/desktop/layout.ts";
import { phaseFor, utterance } from "../src/loop/desktop/model.ts";

const main = { name: "main", x: 0, y: 20, width: 1920, height: 1020, scale: 1 };
const left = { name: "left", x: -2560, y: -60, width: 2560, height: 1400, scale: 1.5 };
const areas = [main, left];
const start = restore("phone", null, areas, main);
const grab = { x: 80, y: 30 };

test("phone fits the live picture, controls and saved width rather than the previous height", () => {
  const fit = { aspect: 9 / 16, insetX: 36, insetY: 153 };
  const watch = fitPhone({ ...start, width: 416, height: 1040 }, fit);
  assert.equal(watch.height, 829);
  const taken = fitPhone(watch, { ...fit, insetY: 203 });
  assert.equal(taken.height, 879);
  assert.equal(taken.width, watch.width);
  const landscape = fitPhone(taken, { ...fit, aspect: 16 / 9 });
  assert.equal(landscape.height, 367);
  assert.equal(restore("phone", landscape, areas, main).width, 416);
  assert.equal(restore("phone", landscape, areas, main, undefined, fit).height, watch.height);
  assert.equal(restorePhoneSize(landscape, fit).width, 332);
  const bottom = fitPhone({ ...landscape, side: "bottom" }, fit);
  assert.equal(bottom.y + bottom.height, main.y + main.height);
  const short = fitPhone({ ...taken, area: { ...main, height: 640 } }, fit);
  assert.equal(short.height, 640);
  assert.ok(short.width < watch.width);
  assert.equal(fitPhone({ ...short, area: main }, fit).width, watch.width);
  assert.equal(short.y, main.y);
});

test("a measured phone scales its picture only and keeps the opposite corner on a second monitor", () => {
  const fit = { aspect: 0.5, insetX: 36, insetY: 164 };
  const view = fitPhone(start, fit);
  const moved = movePanel("phone", view, grab, { x: -1520, y: 210 }, left, false, fit);
  assert.equal(moved.width, 498);
  assert.equal(moved.height, view.height * 1.5);
  const next = resize("phone", moved, "nw", -30, -60, fit);
  assert.equal(next.height, moved.height + 60);
  assert.equal(next.x + next.width, moved.x + moved.width);
  assert.equal(next.y + next.height, moved.y + moved.height);
  assert.deepEqual(resize("phone", next, "nw", 30, 60, fit), moved);
});

test("Mac window points survive switching scales and reopening an old Retina layout", () => {
  const retina = { name: "Mac", x: 0, y: 48, width: 2880, height: 1752, scale: 2 };
  const external = { name: "HD", x: 1440, y: 24, width: 1920, height: 1056, scale: 1 };
  const mac = inPoints(retina);
  const displays = [mac, inPoints(external)];
  const saved = restore("phone", null, [retina], retina);
  const old = restore("phone", saved, displays, external);
  assert.equal(old.width, 332);
  assert.equal(old.height, 830);
  assert.equal(old.y, saved.y / 2);
  const point = { x: 1730, y: 130 };
  const moved = movePanel("phone", old, grab, point, screenFor(point, displays, mac), true);
  assert.equal(moved.area.name, "HD");
  assert.equal(moved.width, old.width);
  assert.equal(moved.x, 1650);
  assert.equal(moved.y, 100);
});

test("a minimum-size phone can slide out of the bottom right and grow inward", () => {
  const corner = { ...start, side: "right", pinned: false, x: 1664, y: 400, width: 256, height: 640 };
  const moved = movePanel("phone", corner, grab, { x: 1480, y: 430 }, main, true);
  assert.equal(moved.side, null);
  assert.equal(moved.x, 1400);
  const larger = resize("phone", corner, "nw", -40, -100);
  assert.equal(larger.width, 296);
  assert.equal(larger.height, 740);
  assert.equal(larger.x + larger.width, 1920);
  assert.equal(larger.y + larger.height, 1040);
  const normal = restorePhoneSize(corner);
  assert.equal(normal.height, 830);
  assert.equal(normal.side, null);
  assert.equal(normal.pinned, false);
  assert.equal(normal.x + normal.width, 1920);
  assert.equal(normal.y + normal.height, 1040);
});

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
