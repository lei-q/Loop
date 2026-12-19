import { expect, test } from "bun:test";
import { SMA_SPECS } from "./loop-tools";
import { CHAT_SYSTEM } from "./chat";

test("SMA 工具规格保持唯一且可用于路由", () => {
  const ids = SMA_SPECS.map((spec) => spec.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(SMA_SPECS).toHaveLength(6);
  expect(SMA_SPECS.every((spec) => spec.app && spec.label && (spec.kind === "browse" || spec.kind === "comment"))).toBe(true);
  expect(SMA_SPECS.filter((spec) => spec.kind === "browse")).toHaveLength(5);
  for (const spec of SMA_SPECS) expect(CHAT_SYSTEM).toContain(spec.id);
});
