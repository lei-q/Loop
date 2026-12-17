import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Observation, PlannerView } from "../execution/loop.ts";
import type { ModelRequest, ModelResponse } from "./client.ts";
import { ModelPlanner } from "./planner.ts";
import type { ModelRouter } from "./router.ts";

const BLOCK = "<memory-context>\nMEMORY (your personal notes):\n- 小红书搜索要点页面上的「搜索」按钮\n</memory-context>";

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
    task: { runId: "r1", scope: { kind: "account", account_id: "a" }, deviceId: null, trigger: "user", mode: "execution", taskText: "在小红书搜索“露营”", subgoals: [] },
    subgoal: { id: "task", description: "搜索露营", acceptanceRules: ["完成"], accept: () => false },
    attempt: 1,
    mode: "execution",
    observation: { package: "com.xingin.xhs", activity: "A.Search", fingerprint: "fp", texts: ["搜索"], inputFocused: false, composerText: null, pageKind: null } as unknown as Observation,
    lastDecision: null,
    pendingAction: null,
    feedback: null,
    lastExecution: null,
    recordModelCall: (p) => recorded.push(p as Record<string, unknown>),
  };
}

describe("规划提示词注入长期记忆", () => {
  test("传了 memory 选项：提示词带记忆块，ModelCalled 摘要标出记忆条数", async () => {
    const requests: ModelRequest[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    const planner = new ModelPlanner({ router: fakeRouter(requests), memory: { block: BLOCK, count: 2 } });
    await planner.next(fakeView(recorded));
    const prompt = (requests[0]!.parts[0] as { text: string }).text;
    assert.match(prompt, /长期记忆/);
    assert.ok(prompt.includes(BLOCK), "记忆块原样进入提示词");
    assert.match(String(recorded[0]!.input_summary), /长期记忆 2 条/);
  });

  test("没传 memory 或块为空：提示词里没有长期记忆段", async () => {
    const requests: ModelRequest[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    await new ModelPlanner({ router: fakeRouter(requests) }).next(fakeView(recorded));
    const prompt = (requests[0]!.parts[0] as { text: string }).text;
    assert.ok(!prompt.includes("长期记忆"));
    assert.ok(!String(recorded[0]!.input_summary).includes("长期记忆"));
    const requests2: ModelRequest[] = [];
    const planner = new ModelPlanner({ router: fakeRouter(requests2), memory: { block: "", count: 0 } });
    await planner.next(fakeView([]));
    assert.ok(!(requests2[0]!.parts[0] as { text: string }).text.includes("长期记忆"));
  });
});
