import { expect, test } from "bun:test";
import type { LensRun } from "../../../shared/lens";
import { commands, phoneCount, phoneNames } from "./phone-commands";
import { lensApi } from "./lens-api";

test("phone decisions and execution receipts have different statuses, even for the same task", () => {
  const sample = {
    id: "abc",
    mode: "deep",
    method: "engine",
    calls: [
      {
        at: 101,
        decisions: [
          { name: "phone_task", status: "returned", args: { app: "xhs", text: "private", token: "private" } },
          { name: "list_jobs" },
        ],
      },
    ],
    events: [
      { at: 102, name: "ActionRequested", status: "act.tap" },
      { at: 103, name: "GuardDecided", status: "block" },
      { at: 104, name: "ActionRequested", status: "act.swipe" },
      { at: 105, name: "ActionExecuted", status: "失败" },
      { at: 106, name: "ActionRequested", status: "act.back" },
    ],
  } as unknown as LensRun;
  expect(phoneCount(sample)).toBe(4);
  const rows = commands([sample]);
  expect(rows.map((s) => s.status)).toEqual(["returned", "已拦截", "失败", "未见执行回执"]);
  expect(rows[0].params?.app).toBe("xhs");
  expect(JSON.stringify(rows)).not.toContain("private");
  expect(rows[0].exact).toBeTrue();
  expect(rows[1].exact).toBeUndefined();
  expect(rows[1].call).toBe(1);
  sample.mode = "stats";
  expect(commands([sample])[0].params).toBeUndefined();
});
test("skill decisions are suggestions, and malformed responses are not commands", () => {
  const sample = {
    id: "a",
    mode: "deep",
    method: "skill_step",
    events: [],
    calls: [
      { at: 9, text: JSON.stringify({ kind: "input", text: "private", reason: "private" }), decisions: [] },
      { at: 10, text: '{"kind":"swipe"', decisions: [] },
    ],
  } as unknown as LensRun;
  expect(phoneNames(sample)).toEqual(["input"]);
  expect(phoneCount(sample)).toEqual(1);
  expect(commands([sample])[0].status).toEqual("仅模型建议");
  expect(JSON.stringify(commands([sample]))).not.toContain("private");
  sample.mode = "stats";
  expect(phoneCount(sample)).toBe(0);
});
test("demo cannot query the local task database or engine trajectory", async () => {
  await expect(lensApi(true, { op: "steps" })).rejects.toThrow("示例");
  await expect(lensApi(true, { op: "phone", id: "a" })).rejects.toThrow("示例");
});
