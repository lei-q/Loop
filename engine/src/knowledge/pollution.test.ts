import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { failuresWithin, isSuspect, suspects } from "./pollution.ts";

/**
 * 知识污染记录（P1-6）：近期连续失败的流程标为「存疑」并进复验队列。
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const pb = (outcomes: Array<{ at: number; success: boolean }>, invalid = false) => ({
  id: "pb-x",
  app: "com.demo",
  template: "t",
  steps: [],
  outcomes,
  invalid,
});

describe("存疑判定", () => {
  test("窗口内失败两次：存疑", () => {
    const p = pb([{ at: NOW - DAY, success: false }, { at: NOW - 2 * DAY, success: false }]);
    assert.equal(failuresWithin(p, NOW), 2);
    assert.equal(isSuspect(p, NOW), true);
  });

  test("一次在窗口内、一次在窗口外：不存疑（半年前的失败说明不了今天）", () => {
    const p = pb([{ at: NOW - DAY, success: false }, { at: NOW - 30 * DAY, success: false }]);
    assert.equal(failuresWithin(p, NOW), 1);
    assert.equal(isSuspect(p, NOW), false);
  });

  test("一次失败 + 几次成功：不存疑", () => {
    const p = pb([{ at: NOW - DAY, success: false }, { at: NOW - DAY, success: true }, { at: NOW, success: true }]);
    assert.equal(isSuspect(p, NOW), false);
  });

  test("已失效的流程不算存疑（失效是更强的结论）", () => {
    const p = pb([{ at: NOW - DAY, success: false }, { at: NOW - 2 * DAY, success: false }], true);
    assert.equal(isSuspect(p, NOW), false);
  });

  test("排序：窗口内失败多的排前面", () => {
    const a = pb([{ at: NOW - DAY, success: false }, { at: NOW - DAY, success: false }]);
    const b = { ...pb([{ at: NOW - DAY, success: false }, { at: NOW - DAY, success: false }, { at: NOW, success: false }]), id: "pb-y" };
    assert.deepEqual(suspects([a, b], NOW).map((x) => x.id), ["pb-y", "pb-x"]);
  });
});
