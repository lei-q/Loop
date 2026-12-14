import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Playbook } from "./playbook.ts";
import { daysSinceLastSuccess, isStale, revalidationDue, STALE_AFTER_DAYS } from "./staleness.ts";

/**
 * 过期检测（P1-6 的补充）：可信流程长时间没成功过，就可能是界面变了。
 * 这类过期不会自己暴露——没人跑就不失败——所以要在空闲窗口主动复验。
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 11);

function playbook(over: Partial<Playbook> & { outcomes?: Playbook["outcomes"] } = {}): Playbook {
  return {
    id: over.id ?? "pb-1",
    app: over.app ?? "com.xingin.xhs",
    template: over.template ?? "在小红书搜索“{参数}”",
    steps: over.steps ?? [{ from: "n1", action: { primitive: "act.tap", args: {}, target: null }, to: "n2" }],
    invalid: over.invalid ?? false,
    outcomes: over.outcomes ?? [
      { at: NOW - 1 * DAY, success: true },
      { at: NOW - 1 * DAY, success: true },
      { at: NOW - 2 * DAY, success: true },
    ],
  };
}

describe("过期判定", () => {
  test("最近成功过的可信流程不算过期", () => {
    assert.equal(isStale(playbook(), NOW), false);
    assert.equal(daysSinceLastSuccess(playbook(), NOW), 1);
  });

  test("超过阈值没有成功：过期", () => {
    // 成功次数要足够多：8 天后仍然「可信」但已超过过期阈值，才是要检测的那类
    const old = playbook({
      outcomes: Array.from({ length: 8 }, () => ({ at: NOW - (STALE_AFTER_DAYS + 1) * DAY, success: true })),
    });
    assert.equal(isStale(old, NOW), true);
    assert.equal(daysSinceLastSuccess(old, NOW), STALE_AFTER_DAYS + 1);
  });

  test("从未成功过的流程：不算过期，交给存疑与置信度（它本来就不是可信状态）", () => {
    const never = playbook({ outcomes: [{ at: NOW - 1 * DAY, success: false }] });
    assert.equal(daysSinceLastSuccess(never, NOW), null);
    assert.equal(isStale(never, NOW), false);
  });

  test("只有失败记录、但还没可信：不算过期，交给存疑与置信度", () => {
    const failing = playbook({ outcomes: [{ at: NOW - 1 * DAY, success: false }] });
    assert.equal(isStale(failing, NOW), false, "候选不承担过期义务");
  });

  test("失效的流程不算过期", () => {
    assert.equal(isStale(playbook({ invalid: true }), NOW), false);
  });
});

describe("复验队列", () => {
  test("存疑（近期失败）排在过期前面", () => {
    const suspect = playbook({
      id: "pb-suspect",
      outcomes: [
        { at: NOW - DAY, success: true },
        { at: NOW - DAY, success: false },
        { at: NOW - 2 * DAY, success: false },
        { at: NOW - 2 * DAY, success: true },
        { at: NOW - 3 * DAY, success: true },
        { at: NOW - 3 * DAY, success: true },
      ],
    });
    const stale = playbook({
      id: "pb-stale",
      outcomes: Array.from({ length: 9 }, () => ({ at: NOW - 20 * DAY, success: true })),
    });
    const due = revalidationDue([stale, suspect], NOW);
    assert.deepEqual(
      due.map((d) => d.playbook.id),
      ["pb-suspect", "pb-stale"],
    );
    assert.deepEqual(due[0]!.reasons, ["suspect"]);
    assert.deepEqual(due[1]!.reasons, ["stale"]);
  });


  test("按 risk 排序：过期越久越靠前", () => {
    const older = playbook({ id: "pb-older", outcomes: Array.from({ length: 10 }, () => ({ at: NOW - 15 * DAY, success: true })) });
    const newer = playbook({ id: "pb-newer", outcomes: Array.from({ length: 6 }, () => ({ at: NOW - 9 * DAY, success: true })) });
    assert.deepEqual(
      revalidationDue([newer, older], NOW).map((d) => d.playbook.id),
      ["pb-older", "pb-newer"],
    );
  });

  test("limit 截断", () => {
    const a = playbook({ id: "pb-a", outcomes: Array.from({ length: 8 }, () => ({ at: NOW - 10 * DAY, success: true })) });
    const b = playbook({ id: "pb-b", outcomes: Array.from({ length: 6 }, () => ({ at: NOW - 8 * DAY, success: true })) });
    assert.equal(revalidationDue([a, b], NOW, { limit: 1 }).length, 1);
  });

  test("都新鲜的流程：不需要复验", () => {
    assert.deepEqual(revalidationDue([playbook()], NOW), []);
  });
});
