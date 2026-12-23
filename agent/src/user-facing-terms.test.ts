import { expect, test } from "bun:test";
import { userFacingTerms, type ChatRequest } from "../planner/chat";

test("ordinary replies hide internal Agent names, while architecture questions keep them available", () => {
  const ordinary = { messages: [{ role: "user" as const, text: "帮我写一篇小红书文案" }] } as ChatRequest;
  expect(userFacingTerms("内容助手调用 delegate_agent 后交给 LOOP", ordinary)).toBe("内容建议调用 专业分析 后交给 LOOP");
  const architecture = { messages: [{ role: "user" as const, text: "多 Agent 的角色怎么配置" }] } as ChatRequest;
  expect(userFacingTerms("内容助手和 delegate_agent 是怎么配置的", architecture)).toBe("内容助手和 delegate_agent 是怎么配置的");
});
