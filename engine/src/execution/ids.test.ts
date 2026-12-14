import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { idFor, newPendingActionId, newRunId } from "./ids.ts";

describe("运行 id：同一毫秒也不能撞", () => {
  test("同一时间戳、不同随机：两个 id 不同；同进程连续生成也不重复", () => {
    const a = idFor("task", 1_000, () => 0.1);
    const b = idFor("task", 1_000, () => 0.9);
    assert.notEqual(a, b);
    assert.match(a, /^task-1000-[0-9a-f]{8}$/);
  });

  test("连续生成 1000 个：没有重复", () => {
    const ids = new Set(Array.from({ length: 1_000 }, () => newRunId(1_000)));
    assert.equal(ids.size, 1_000);
  });

  test("待确认动作 id 同样带随机位", () => {
    assert.match(newPendingActionId(5), /^pa-5-[0-9a-f]{8}$/);
  });
});
