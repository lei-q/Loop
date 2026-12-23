import { expect, test } from "bun:test";
import { SMA_SPECS } from "../skills/loop-tools";
import { CHAT_SYSTEM } from "../planner/chat";

test("SMA 工具规格保持唯一且可用于路由", () => {
  const ids = SMA_SPECS.map((spec) => spec.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(SMA_SPECS.filter(s => s.platform === "xhs" && s.kind === "publish").map(s => s.media).sort()).toEqual(["image", "text", "video"]);
  expect(SMA_SPECS.every((spec) => spec.app && spec.label && spec.flow && spec.kind && spec.sha256.length === 64)).toBe(true);
  expect(SMA_SPECS.filter((spec) => spec.kind === "browse")).toHaveLength(5);
  for (const spec of SMA_SPECS) expect(CHAT_SYSTEM).toContain(spec.id);
});
