import { expect, test } from "bun:test";
import { readDecision } from "../skills/decision";
import { buildChatSystem, type ChatRequest } from "../planner/chat";

test("对话自动加载决策规则", () => {
  expect(buildChatSystem({ messages: [] } as unknown as ChatRequest)).toContain("自主决策与收尾");
});
test("决定只取本次完整原话，模型不能授予继续权限", () => {
  const decide = (action: string, reply: string, evidence = reply) =>
    readDecision(JSON.stringify({action,evidence}),reply).action;
  expect(decide("decline","这一步就别查了")).toBe("decline");
  expect(decide("end","查到这里就行")).toBe("end");
  expect(decide("continue","可以")).toBe("discuss");
  expect(decide("decline","不需要吗？")).toBe("discuss");
  expect(decide("end","我问你为什么","不需要")).toBe("discuss");
  expect(readDecision("not json", "先等等").action).toBe("discuss");
});
