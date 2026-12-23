import { expect, test } from "bun:test";
import { heat, needsReview } from "../src/loop/pages/settings/skillUsage";
import type { AiSkill } from "../src/loop/api";

const skill: AiSkill = {
  id: "a", name: "A", description: "", path: "", icon: "", tools: [], enabled: true, source: "builtin",
};
const usage = { firstSeenAt: 1, lastUsedAt: null, idleDays: 30, calls7d: 0, calls30d: 0, total: 0 };

test("review only enabled skills with a full idle window", () => {
  expect(needsReview(skill)).toBe(false);
  expect(needsReview({ ...skill, usage })).toBe(true);
  expect(needsReview({ ...skill, enabled: false, usage })).toBe(false);
  expect(needsReview({ ...skill, usage: { ...usage, idleDays: 29 } })).toBe(false);
  expect(needsReview({ ...skill, usage: { ...usage, total: 1, lastUsedAt: 2 } })).toBe(true);
  expect(needsReview({ ...skill, usage: { ...usage, calls30d: 1, idleDays: 0 } })).toBe(false);
});

test("heat reflects recent calls, independent of lifetime usage", () => {
  expect([0, 1, 3, 4, 11, 12].map(calls30d => heat({ ...usage, total: 100, calls30d }).level))
    .toEqual([0, 1, 1, 2, 2, 3]);
});
