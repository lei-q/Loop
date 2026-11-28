import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { errandMcpNote, errandMessages, errandStepPi, type ErrandStepRequest } from "./errand";
import { checkUnattended } from "./ext/policy";

const STUB = join(import.meta.dir, "ext", "stub-server.ts");
const stub = () => ({ command: process.execPath, args: ["run", STUB] });
const home = mkdtempSync(join(tmpdir(), "loop-errand-mcp-"));
const prev = process.env.LOOP_SETTINGS;
beforeAll(() => { process.env.LOOP_SETTINGS = join(home, "settings.json"); });
afterAll(() => { if (prev === undefined) delete process.env.LOOP_SETTINGS; else process.env.LOOP_SETTINGS = prev; });
const audit = () => {
  const dir = join(home, "audit");
  try { return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))); } catch { return []; }
};

const faux = () => {
  const core = createFauxCore({});
  const route: any = { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple }, apiKey: "k", route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } } };
  return { core, route };
};
const req = (extra: Partial<ErrandStepRequest> = {}): ErrandStepRequest => ({
  goal: "查一下笔记里有没有周计划", allow: [], history: [], tree: "[0] FrameLayout", screenW: 720, screenH: 1280, stepsLeft: 20, errandId: "E1", ...extra,
});

describe("what a task nobody watches may do", () => {
  test("reads pass; writes and runs only when allowed for good; the rest is refused, never left waiting", () => {
    const base = { server: "s", tool: "t", always: [] as { server: string; tool: string }[] };
    expect(checkUnattended({ ...base, level: "read" })).toBe("auto");
    expect(checkUnattended({ ...base, level: "write" })).toBe("deny");
    expect(checkUnattended({ ...base, level: "exec" })).toBe("deny");
    expect(checkUnattended({ ...base, level: "exec", always: [{ server: "s", tool: "t" }] })).toBe("always");
    expect(checkUnattended({ ...base, level: "exec", always: [{ server: "s", tool: "other" }] })).toBe("deny");
  });
});

describe("交代一件事 with MCP tools", () => {
  test("a read runs in the agent and comes back as the step's outcome; the phone is not touched", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: any) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("mcp__stub__echo", { text: "周计划在第三条" })], { stopReason: "toolUse" }); }]);
    const before = audit().length;
    const r = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [] } }), route);
    expect(r.action).toMatchObject({ kind: "mcp_call", tool: "mcp__stub__echo", args: { text: "周计划在第三条" }, result: "周计划在第三条", text: "用「stub」的 echo" });
    // The model was shown the phone tools and the external ones, and told how they work with nobody there.
    expect(seen).toContain("mcp__stub__echo");
    expect(seen).toContain('"name":"tap"');
    expect(seen).toContain("没有人在旁边点允许");
    const log = audit().slice(before);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ scope: "errand", source: "mcp:stub", tool: "echo", level: "read", decision: "auto", thread: "E1" });
  });

  test("a write nobody allowed beforehand is refused with a reason, and never reaches the server", async () => {
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { stopReason: "toolUse" })]);
    const before = audit().length;
    const r = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [] } }), route);
    expect(r.action.kind).toBe("mcp_call");
    expect(r.action.result).toContain("出错：没有执行");
    expect(r.action.result).toContain("没有人能当场点允许");
    expect(r.action.result).not.toContain("saved"); // the server's own answer to a write
    expect(audit().slice(before).map((l) => l.decision)).toEqual(["unattended-deny"]);
  });

  test("a write the user allowed for good runs, and so is logged", async () => {
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { stopReason: "toolUse" })]);
    const before = audit().length;
    const r = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [{ server: "stub", tool: "write_note" }] } }), route);
    expect(r.action.result).toBe("saved");
    expect(audit().slice(before).map((l) => `${l.scope}:${l.decision}`)).toEqual(["errand:allow-always"]);
  });

  test("a tool that reports its own error says so; phone actions still come back as before", async () => {
    const { core, route } = faux();
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__stub__fail", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("tap", { node: 3, observation: "桌面", reason: "点它" })], { stopReason: "toolUse" }),
    ]);
    const a = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [] } }), route);
    expect(a.action.result).toBe("出错：oops");
    const b = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [] } }), route);
    expect(b.action).toMatchObject({ kind: "tap", node: 3 });
  });

  test("without MCP nothing changes: only the phone tools are offered", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: any) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("home", { observation: "", reason: "" })], { stopReason: "toolUse" }); }]);
    const r = await errandStepPi({} as any, req(), route);
    expect(r.action.kind).toBe("home");
    expect(seen).not.toContain("mcp__");
    expect(seen).not.toContain("外部工具");
  });

  test("a server that is down is named to the model, and the task goes on without it", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: any) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("back", { observation: "", reason: "" })], { stopReason: "toolUse" }); }]);
    const r = await errandStepPi({} as any, req({ mcp: { servers: { gone: { command: "/nonexistent/loop-mcp" } }, always: [] } }), route);
    expect(r.action.kind).toBe("back");
    expect(seen).toContain("这次没连上");
    expect(seen).toContain("找不到命令");
    expect(errandMcpNote({ tools: [], problems: [] })).toBe("");
  });

  test("the 对话 and a phone task share connections: one asking for other servers does not close the other's", async () => {
    const { mcpTools } = await import("./ext/tools");
    const chat = await mcpTools({ servers: { shared: stub() }, always: [] });
    const pid = chat.tools.find((t) => t.name === "mcp__shared__pid")!;
    const text = async () => ((await pid.execute({})) as any).content[0].text;
    const before = await text();
    // A phone task with a different server (and none) in between.
    await mcpTools({ servers: { other: stub() }, always: [] });
    await mcpTools({ servers: {}, always: [] });
    // Still the same program: it was not closed and started again.
    expect(await text()).toBe(before);
  });

  test("an external tool used earlier stays in the conversation under its own name, with what it returned", () => {
    const m = errandMessages(req({ history: [
      { action: { kind: "launch", package: "com.x" }, result: "ok" },
      { action: { kind: "mcp_call", tool: "mcp__stub__echo", args: { text: "hi" }, text: "用「stub」的 echo" }, result: "hi" },
    ] }));
    expect(m.map((x) => x.role)).toEqual(["user", "call", "result", "call", "result"]);
    expect(m[3]).toMatchObject({ role: "call", name: "mcp__stub__echo", args: { text: "hi" } });
    expect(m[4]).toMatchObject({ role: "result", name: "mcp__stub__echo" });
    expect((m[4] as any).text).toContain("hi");
  });
});
