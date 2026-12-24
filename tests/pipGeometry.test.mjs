import assert from "node:assert/strict";
import test from "node:test";
import { edges, panelSize, resizeDesktop, resizePanel } from "../src/loop/ui/pipGeometry.ts";

const start = { x: -900, y: 120, width: 320, height: 800 };

test("all edges and corners scale proportionally and keep the opposite edge in place", () => {
  for (const edge of edges) {
    for (const distance of [1, -1]) {
      const dx = edge.includes("w") ? -40 : 40;
      const dy = edge.includes("n") ? -100 : 100;
      const box = resizePanel(start, edge, dx * distance, dy * distance, 1200);
      assert.equal(box.height, 800 + 100 * distance, edge);
      assert.equal(box.width, box.height * 0.4, edge);
      assert.equal(box.x, start.x - (edge.includes("w") ? 40 * distance : 0), edge);
      assert.equal(box.y, start.y - (edge.includes("n") ? 100 * distance : 0), edge);
    }
  }
});

test("diagonal drags with uneven deltas use the initial aspect ratio", () => {
  const box = resizePanel(start, "se", 90, 11, 1600);
  assert.ok(box.height > start.height);
  assert.ok(Math.abs(box.width - box.height * 0.4) <= 0.5);
});

test("limit size to the current display and keep controls usable", () => {
  assert.deepEqual(panelSize(1600, 720), { width: 288, height: 720 });
  assert.deepEqual(panelSize(50, 1080), { width: 256, height: 640 });
  assert.deepEqual(panelSize(1400, 2160), { width: 560, height: 1400 });
});

test("a zoomed WebView on a scaled desktop keeps the physical anchor and remembers the logical height", () => {
  const area = { top: 0, height: 2100 };
  const bounds = { x: 3415, y: 576, width: 380, height: 949 };
  const next = resizeDesktop(bounds, "nw", 40, 80, 1.3125, 1.25, area);
  assert.equal(next.x + next.width, bounds.x + bounds.width);
  assert.equal(next.y + next.height, bounds.y + bounds.height);
  assert.equal(next.height, Math.round(next.savedHeight * 1.25));
  assert.ok(next.height < bounds.height);
});

test("a large side drag keeps the title and footer reachable on an upper monitor", () => {
  const area = { top: -1200, height: 1200 };
  const next = resizeDesktop({ ...start, y: -930 }, "e", 500, 0, 1, 1, area);
  assert.equal(next.y, -1200);
  assert.equal(next.height, 1200);
});
