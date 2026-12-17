import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Observation, PlannerView, ScreenElement } from "../execution/loop.ts";
import type { ModelRequest, ModelResponse } from "./client.ts";
import { ModelPlanner } from "./planner.ts";
import { budgetJoin, describeElements, describeElementsBudget } from "./prompt-budget.ts";
import type { ModelRouter } from "./router.ts";

function el(i: number, over: Partial<ScreenElement> = {}): ScreenElement {
  return {
    text: `条目${i}`,
    desc: "",
    clickable: false,
    editable: false,
    focused: false,
    bounds: [0, i, 10, i + 10],
    ...over,
  };
}

function makeView(over: { observation?: Partial<Observation>; elements?: ScreenElement[]; taskText?: string } = {}): PlannerView {
  const elements = over.elements ?? [el(0, { text: "搜索", clickable: true })];
  const observation = {
    package: "com.xingin.xhs",
    activity: "A.Search",
    fingerprint: "fp",
    texts: [],
    inputFocused: false,
    composerText: null,
    pageKind: null,
    elements,
    ...(over.observation ?? {}),
  } as unknown as Observation;
  return {
    task: { runId: "r1", scope: { kind: "account", account_id: "a" }, deviceId: null, trigger: "user", mode: "execution", taskText: over.taskText ?? "在小红书搜索“露营”", subgoals: [] },
    subgoal: { id: "task", description: "搜索露营", acceptanceRules: ["完成"], accept: () => false },
    attempt: 1,
    mode: "execution",
    observation,
    lastDecision: null,
    pendingAction: null,
    feedback: null,
    lastExecution: null,
    recordModelCall: () => {},
  } as unknown as PlannerView;
}

type Answer = { text: string } | { error: string; errorKind?: string };

function captureRouter(answers: Answer[], requests: string[]): ModelRouter {
  let i = 0;
  return {
    mayShareUiTree: true,
    canSeeScreens: () => false,
    async call(_role: string, req: ModelRequest): Promise<ModelResponse> {
      requests.push((req.parts[0] as { text: string }).text);
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if ("error" in a) {
        return {
          ok: false,
          text: "",
          error: a.error,
          ...(a.errorKind ? { errorKind: a.errorKind as ModelResponse["errorKind"] } : {}),
          model: "fake",
          tokens: { input: 0, output: 0 },
          cost: 0,
          latencyMs: 1,
          timedOut: false,
        };
      }
      return { ok: true, text: a.text, error: null, model: "fake", tokens: { input: 0, output: 0 }, cost: 0, latencyMs: 1, timedOut: false };
    },
  } as unknown as ModelRouter;
}

const DONE: Answer = { text: '{"observe":"看到了","action":"done","reason":"好了"}' };

describe("提示词预算：元素与列表裁剪", () => {
  test("元素不超预算时与完整渲染一致；超预算时按重要度裁剪并保留原下标", () => {
    const small = [el(0, { text: "搜索" }), el(1, { text: "我", clickable: true })];
    assert.equal(describeElementsBudget(small, 9999), describeElements(small));

    const many: ScreenElement[] = Array.from({ length: 200 }, (_, i) =>
      i === 5
        ? { ...el(i, { text: "按钮", clickable: true }), bounds: [0, 0, 10, 10] }
        : el(i, { text: `很长的控件文字${i}`, bounds: [0, i, 10, i + 10] }),
    );
    const out = describeElementsBudget(many, 500);
    assert.ok(out.length <= 500 + 80, `len=${out.length}`);
    assert.match(out, /预算内列出 \d+ 个，其余 \d+ 个已省略/);
    assert.match(out, /\[5\] 文字「按钮」.*可点/, "保留原下标，不重新编号");
    const shownIndices = [...out.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    assert.deepEqual(shownIndices, [...shownIndices].sort((a, b) => a - b), "按原顺序输出");
    assert.equal(describeElementsBudget(many, 0), "（共 200 个屏幕元素，按上下文预算省略）");
  });

  test("budgetJoin：装得下原样拼接；装不下注明总数与省略数", () => {
    assert.deepEqual(budgetJoin(["a", "b", "c"], " | ", 99), { text: "a | b | c", omitted: 0 });
    const got = budgetJoin(["条目一", "条目二", "条目三", "条目四"], " | ", 12);
    assert.equal(got.omitted, 2);
    assert.match(got.text, /^条目一 \| 条目二 \| …（共 4 条，已省略 2 条）$/);
    assert.deepEqual(budgetJoin([], " | ", 10), { text: "", omitted: 0 });
  });
});

describe("规划提示词：预算、稳定前缀与超限重试", () => {
  test("元素很多时提示词不超过预算，并保留屏幕元素段", async () => {
    const requests: string[] = [];
    const planner = new ModelPlanner({ router: captureRouter([DONE], requests), maxPromptChars: 2600 });
    const elements = Array.from({ length: 300 }, (_, i) => el(i, { text: `条目文字${i}`, clickable: i % 7 === 0 }));
    await planner.next(makeView({ elements }));
    assert.ok(requests[0]!.length <= 2600, `len=${requests[0]!.length}`);
    assert.match(requests[0]!, /屏幕元素/);
    assert.match(requests[0]!, /预算内列出|按上下文预算省略/);
  });

  test("稳定前缀：任务/子目标/长期记忆在前，每步变化的内容在后；不同画面开头一致", async () => {
    const block = "<memory-context>\nMEMORY (your personal notes):\n- 搜索要点页面上的按钮\n</memory-context>";
    const reqA: string[] = [];
    const reqB: string[] = [];
    const pA = new ModelPlanner({ router: captureRouter([DONE], reqA), memory: { block, count: 1 } });
    const pB = new ModelPlanner({ router: captureRouter([DONE], reqB), memory: { block, count: 1 } });
    await pA.next(makeView({ observation: { package: "com.xingin.xhs", activity: "A.Home" } }));
    await pB.next(makeView({ observation: { package: "com.ss.android.ugc.aweme", activity: "A.Feed" } }));
    const a = reqA[0]!;
    const b = reqB[0]!;
    assert.ok(a.indexOf("长期记忆") >= 0);
    assert.ok(a.indexOf("长期记忆") < a.indexOf("前台 app"), "长期记忆在每步变化的前台信息之前");
    assert.ok(a.indexOf("前台 app") < a.indexOf("屏幕元素"), "画面元素在最后");
    const cut = a.indexOf("本次运行已用时");
    assert.ok(cut > a.indexOf("长期记忆"));
    assert.equal(a.slice(0, cut), b.slice(0, cut), "每步变化的内容之前是完全相同的前缀");
  });

  test("上下文超限：预算减半后重试一次并成功，模型调用摘要标出压缩重试", async () => {
    const requests: string[] = [];
    const recorded: Array<Record<string, unknown>> = [];
    const planner = new ModelPlanner({
      router: captureRouter([{ error: "maximum context length exceeded", errorKind: "context_overflow" }, DONE], requests),
      maxPromptChars: 6000,
    });
    const elements = Array.from({ length: 300 }, (_, i) => el(i, { text: `条目文字${i}` }));
    const view = { ...makeView({ elements }), recordModelCall: (p: unknown) => recorded.push(p as Record<string, unknown>) } as unknown as PlannerView;
    const step = await planner.next(view);
    assert.equal(step.kind, "claim_done");
    assert.equal(requests.length, 2);
    assert.ok(requests[1]!.length <= 3000, `第二次提示词应减半：${requests[1]!.length}`);
    assert.ok(requests[1]!.length < requests[0]!.length);
    assert.equal(recorded.length, 2);
    assert.match(String(recorded[1]!.input_summary), /上下文压缩后重试/);
  });

  test("上下文超限重试一次后仍失败：如实失败，不无限重试", async () => {
    const requests: string[] = [];
    const planner = new ModelPlanner({
      router: captureRouter([{ error: "maximum context length exceeded", errorKind: "context_overflow" }], requests),
    });
    const step = await planner.next(makeView());
    assert.equal(step.kind, "subgoal_failed");
    assert.equal(requests.length, 2, "默认重问次数 1：只压缩重试一次");
  });
});
