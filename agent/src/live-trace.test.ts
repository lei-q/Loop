import { expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { chat, chatPi, type ChatRequest } from "../planner/chat";
import { setHostWriter } from "./host";
import { observer, excerpt } from "../planner/live-trace";
import type { TraceEvent } from "../../shared/live-trace";

const skill = "conversation.operations.test";
const req = (): ChatRequest => ({
  messages: [{ role: "user", text: "测试内容" }],
  context: "  · [偏好·你说的·今天] 隐私内容（id secret-12）",
  skills: [],
  accounts: [],
  phonePolicy: "",
  skillCatalog: [{ id: skill, name: "测试", description: "测试" }],
  liveTrace: { run: "R".repeat(32), id: "T".repeat(32), level: "trace", until: Date.now() + 60000 },
});
test("Pi: events arrive before skills return, with the exact active directory and a masked matching memory", async () => {
  const core = createFauxCore({}),
    r = req(),
    events: TraceEvent[] = [];
  core.setResponses([
    fauxAssistantMessage([fauxToolCall("use_skill", { id: skill })], { stopReason: "toolUse" }),
    fauxAssistantMessage("模型回答"),
  ]);
  let seenAtHost = false;
  setHostWriter((line) => {
    const m = JSON.parse(line);
    if (m.method === "trace_event") events.push(m.params);
  });
  try {
    await chatPi(
      {} as never,
      r,
      "chat",
      async (name) => {
        seenAtHost =
          name === "skill" &&
          events.some((e) => e.name === "use_skill" && e.state === "start") &&
          !events.some((e) => e.kind === "skill");
        return { name: "测试", instructions: "保密说明", tools: [], files: [] };
      },
      undefined,
      {
        model: core.getModel(),
        api: { stream: core.stream, streamSimple: core.streamSimple },
        apiKey: "k",
        route: { model: "mock", price: { input: 1, cachedInput: 0, output: 1 } },
      } as never,
    );
  } finally {
    setHostWriter((line) => {
      process.stdout.write(line + "\n");
    });
  }
  expect(seenAtHost).toBe(true);
  expect(events.find((e) => e.name === "initial_tools")?.catalog).toContain("use_skill");
  expect(events.find((e) => e.kind === "catalog")?.catalog).toEqual([skill]);
  const calls = events.filter((e) => e.name === "use_skill");
  expect(calls.map((e) => e.state)).toEqual(["start", "called"]);
  expect(events.find((e) => e.kind === "skill")).toMatchObject({
    name: skill,
    parent: calls[0].span,
    state: "loaded",
    chars: 4,
  });
  expect(events.some((e) => e.kind === "memory" && e.rev)).toBe(true);
  expect(events.at(-1)?.name).toBe("usage");
  expect(JSON.stringify(events)).not.toMatch(/隐私内容|测试内容|保密说明|模型回答|secret-12|preview/);
});
test("deep mode, concurrent tools, receipt links, no ticket and expired ticket", () => {
  const r = req(),
    events: any[] = [];
  expect(observer({ ...r, liveTrace: undefined })).toBeUndefined();
  r.liveTrace!.level = "deep";
  const live = observer(r, (_, e) => events.push(e))!;
  live.start("a", "computer_task", { goal: "测试 a@company.com" });
  live.start("b", "search_memory", { query: "password abc" });
  live.end(
    "b",
    "search_memory",
    { matches: [{ id: "secret-12", scope: "user", kind: "偏好", text: "隐私内容" }] },
    { kind: "tool", id: "search_memory", status: "called" },
  );
  live.end(
    "a",
    "computer_task",
    { computerTaskId: "internal", status: "queued", apiKey: "never" },
    { kind: "tool", id: "computer_task", status: "called" },
  );
  const pc = events.filter((e) => e.name === "computer_task");
  expect(pc[0].span).toBe(pc[1].span);
  expect(pc[1].link).toBe("internal");
  expect(events.some((x) => x.hits === 1)).toBe(true);
  expect(events.filter((x) => x.kind === "memory" && x.rev).map((x) => x.rev)).toEqual([
    events.find((x) => x.kind === "memory").rev,
    events.find((x) => x.kind === "memory").rev,
  ]);
  expect(JSON.stringify(events)).not.toMatch(/a@company|password abc|never/);
  expect(excerpt("token=abc")).toBe("［已隐藏］");
  const count = events.length;
  r.liveTrace!.until = 0;
  live.start("z", "recall", {});
  expect(events.length).toBe(count);
});

test("AI SDK emits exactly one start and one failed result for the requested skill", async () => {
  const usage = {
    inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 10, text: 10, reasoning: 0 },
  };
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: "tool-call" as const,
            toolCallId: "c1",
            toolName: "use_skill",
            input: JSON.stringify({ id: skill }),
          },
          { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: "text-start" as const, id: "1" },
          {
            type: "text-delta" as const,
            id: "1",
            delta: JSON.stringify({ text: "未能读取", action: null, title: null }),
          },
          { type: "text-end" as const, id: "1" },
          { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
        ]),
      },
    ],
  });
  const events: TraceEvent[] = [];
  setHostWriter((line) => {
    const x = JSON.parse(line);
    if (x.method === "trace_event") events.push(x.params);
  });
  try {
    await chat(
      {
        configured: () => true,
        model: () => ({
          model,
          route: { model: "mock", price: { input: 1, cachedInput: 0, output: 1 }, json: "none" },
        }),
      } as never,
      req(),
      async () => ({ error: "private failure" }),
    );
  } finally {
    setHostWriter((line) => {
      process.stdout.write(line + "\n");
    });
  }
  expect(events.filter((x) => x.name === "use_skill").map((x) => x.state)).toEqual(["start", "failed"]);
  expect(events.find((x) => x.kind === "skill")).toMatchObject({ name: skill, state: "failed" });
  expect(JSON.stringify(events)).not.toContain("private failure");
});
