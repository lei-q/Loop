import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Perception, type RawFrame } from "./perception.ts";

const frame = (over: Partial<RawFrame>): RawFrame => ({ treeXml: null, pkg: "com.demo", activity: null, png: null, screen: null, ...over });

describe("感知：读屏失败时只有截图", () => {
  test("没有控件树但有截图：标记 screenOnly", () => {
    const o = new Perception().observe(frame({ png: new Uint8Array([1, 2, 3]), screen: { width: 1080, height: 2400 } }));
    assert.equal(o.screenOnly, true);
    assert.equal(o.raw?.png?.length, 3);
  });

  test("有控件树、或连截图都没有：不标记", () => {
    const xml = `<hierarchy><node class="android.widget.TextView" text="设置" bounds="[0,0][100,100]"/></hierarchy>`;
    assert.notEqual(new Perception().observe(frame({ treeXml: xml })).screenOnly, true);
    assert.notEqual(new Perception().observe(frame({})).screenOnly, true, "什么都没有时也不是 screenOnly");
  });
});
