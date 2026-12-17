import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Observation, PlannerView } from "../execution/loop.ts";
import type { ModelRequest, ModelResponse } from "./client.ts";
import { ModelPlanner } from "./planner.ts";
import type { ModelRouter } from "./router.ts";

function fakeRouter(requests: ModelRequest[]): ModelRouter {
  return {
    mayShareUiTree: true,
    canSeeScreens: () => false,
    async call(_role: string, req: ModelRequest): Promise<ModelResponse> {
      requests.push(req);
      return {
        ok: true,
        text: '{"observe":"已看到","action":"done","reason":"看到了"}',
        error: null,
        model: "fake",
        tokens: { input: 0, output: 0 },
        cost: 0,
        latencyMs: 1,
        timedOut: false,
      };
    },
  } as unknown as ModelRouter;
}

function fakeView(recorded: Array<Record<string, unknown>>): PlannerView {
  return {
    task: { runId: "r1", scope: { kind: "account", account_id: "a" }, deviceId: null, trigger: "user", mode: "execution", taskText: "进设置", subgoals: [] },
    subgoal: { id: "task", description: "进设置", acceptanceRules: ["完成"], accept: () => false },
    attempt: 1,
    mode: "execution",
    observation: { package: "com.xingin.xhs", activity: "A", fingerprint: "fp", texts: [], inputFocused: false, composerText: null, pageKind: null } as unknown as Observation,
    lastDecision: null,
    pendingAction: null,
    feedback: null,
    lastExecution: null,
    recordModelCall: (p) => recorded.push(p as Record<string, unknown>),
  };
}

describe("规划提示词注入技能说明层（P3）", () => {
  test("传了 skills 选项：提示词带技能段，ModelCalled 摘要标出可用技能条数", async () => {
    const requests: ModelRequest[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    const block = "- 小红书进入通用设置（xhs.act，active）：从首页进入通用设置";
    await new ModelPlanner({ router: fakeRouter(requests), skills: { block, count: 1 } }).next(fakeView(recorded));
    const prompt = (requests[0]!.parts[0] as { text: string }).text;
    assert.match(prompt, /可用技能/);
    assert.ok(prompt.includes(block));
    assert.match(String(recorded[0]!.input_summary), /可用技能 1 条/);
  });

  test("没传 skills 或为空：提示词里没有技能段", async () => {
    const requests: ModelRequest[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    await new ModelPlanner({ router: fakeRouter(requests) }).next(fakeView(recorded));
    const prompt = (requests[0]!.parts[0] as { text: string }).text;
    assert.ok(!prompt.includes("可用技能"));
    assert.ok(!String(recorded[0]!.input_summary).includes("可用技能"));
    const requests2: ModelRequest[] = [];
    await new ModelPlanner({ router: fakeRouter(requests2), skills: { block: "", count: 0 } }).next(fakeView([]));
    assert.ok(!(requests2[0]!.parts[0] as { text: string }).text.includes("可用技能"));
  });
});
