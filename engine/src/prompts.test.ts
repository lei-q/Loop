import assert from "node:assert/strict";
import test from "node:test";
import { decisionMaking, evidenceRules } from "../../shared/decision-making.ts";
import { SYSTEM_PROMPT, JUDGE_PROMPT } from "./prompts.ts";

test("手机操作与验收使用共享的决策和证据规则", () => {
  assert.equal(SYSTEM_PROMPT.split(decisionMaking).length, 2);
  assert.ok(SYSTEM_PROMPT.includes("按对象去重"));
  assert.ok(JUDGE_PROMPT.includes(evidenceRules));
});
