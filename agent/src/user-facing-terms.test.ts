import { expect, test } from "bun:test";
import { plainTerms } from "../planner/chat";

test("保持用户原稿中的职业称呼", () => {
  expect(plainTerms("我们在招内容助手和运营助手。")).toBe("我们在招内容助手和运营助手。");
});
