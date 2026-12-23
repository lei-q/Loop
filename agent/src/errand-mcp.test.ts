import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { errandMcpNote, errandMessages, errandStepPi, loadedSkills, type ErrandStepRequest } from "../phone/errand";
import { checkUnattended } from "../mcp/policy";

const STUB = join(import.meta.dir, "../mcp", "stub-server.ts");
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
    // A task reads a screen, whose text anyone may have written: no write or run, whatever was allowed for good.
    expect(checkUnattended({ ...base, level: "exec", always: [{ server: "s", tool: "t" }], tainted: true })).toBe("deny");
    expect(checkUnattended({ ...base, level: "read", tainted: true })).toBe("auto");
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

  test("a write is refused with a reason the model can use, and never reaches the server", async () => {
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { stopReason: "toolUse" })]);
    const before = audit().length;
    const r = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [] } }), route);
    expect(r.action.kind).toBe("mcp_call");
    expect(r.action.result).toContain("出错：没有执行");
    expect(r.action.result).toContain("可能是别人写的");
    expect(r.action.result).not.toContain("saved"); // the server's own answer to a write
    expect(audit().slice(before).map((l) => l.decision)).toEqual(["unattended-tainted"]);
  });

  test("a write the user allowed for good is still refused in a phone task: the task reads screens, and their text may be someone else's", async () => {
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { stopReason: "toolUse" })]);
    const before = audit().length;
    const r = await errandStepPi({} as any, req({ mcp: { servers: { stub: stub() }, always: [{ server: "stub", tool: "write_note" }] } }), route);
    expect(r.action.result).toContain("出错：没有执行");
    expect(r.action.result).toContain("可能是别人写的");
    expect(r.action.result).not.toBe("saved");
    expect(audit().slice(before).map((l) => `${l.scope}:${l.decision}`)).toEqual(["errand:unattended-tainted"]);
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
    const { mcpTools } = await import("../mcp/tools");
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

import { setHostWriter, takeHostReply } from "./host";

describe("交代一件事 with a hand-over from the 对话", () => {
  const brief = "对话里的背景：用户做宠物号\n可以先读的技能（用 use_skill，参数是 id；和这件事无关的别读）：\n- user:猫咪周报「猫咪周报」：整理周报";
  // Loop answers the calls this process makes back to it; the writer sees each request and replies at once.
  const hostSays = (answer: (params: unknown) => { result?: unknown; error?: { message: string } }, asked: unknown[] = []) =>
    setHostWriter((line) => {
      const m = JSON.parse(line);
      asked.push(m.params);
      takeHostReply({ id: m.id, ...answer(m.params) });
    });
  afterAll(() => setHostWriter((line) => { process.stdout.write(`${line}\n`); }));

  test("the hand-over is in the first message every step, and a skill from it is read through Loop", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("use_skill", { id: "user:猫咪周报" })], { stopReason: "toolUse" }); }]);
    const asked: unknown[] = [];
    hostSays(() => ({ result: { name: "猫咪周报", instructions: "先看点赞再看评论" } }), asked);
    const r = await errandStepPi({} as never, req({ brief }), route);
    expect(r.action).toMatchObject({ kind: "mcp_call", tool: "use_skill", args: { id: "user:猫咪周报" }, text: "读技能「猫咪周报」", result: "先看点赞再看评论" });
    expect(asked).toEqual([{ name: "skill", args: { id: "user:猫咪周报" } }]);
    expect(seen).toContain("交接单");
    expect(seen).toContain("用户做宠物号");
    expect(seen).toContain('"name":"use_skill"');
    // Reading it is a step like any other: it stays in the conversation under its own name.
    const m = errandMessages(req({ brief, history: [{ action: r.action, result: r.action.result ?? "" }] }));
    expect(m[1]).toMatchObject({ role: "call", name: "use_skill", args: { id: "user:猫咪周报" } });
    await loadedSkills([{ action: r.action, result: r.action.result ?? "" }]);
    expect(asked[1]).toEqual({ name: "skill", args: { id: "user:猫咪周报", replay: true } });
  });

  test("a task with no skills listed has no use_skill tool", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("wait", { observation: "", reason: "等" })], { stopReason: "toolUse" }); }]);
    await errandStepPi({} as never, req({ brief: "对话里的背景：用户做宠物号" }), route);
    expect(seen).toContain("用户做宠物号");
    expect(seen).not.toContain("use_skill");
  });

  test("a skill that cannot be read is an error the model can act on, not a failed step", async () => {
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage([fauxToolCall("use_skill", { id: "nope" })], { stopReason: "toolUse" })]);
    hostSays(() => ({ error: { message: "没有这个技能：nope" } }));
    const r = await errandStepPi({} as never, req({ brief }), route);
    expect(r.action).toMatchObject({ kind: "mcp_call", tool: "use_skill", result: "出错：没有这个技能：nope" });
  });
});

describe("tap_at: tapping where the screenshot shows something the structure has no element for", () => {
  const tools = async (extra: Partial<ErrandStepRequest>) => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: any) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("wait", { observation: "", reason: "等" })], { stopReason: "toolUse" }); }]);
    await errandStepPi({} as any, req(extra), route);
    return seen;
  };

  test("offered in a read-only task that has the structure and a screenshot; not when anything may be pressed that cannot be taken back, or the structure is missing", async () => {
    expect(await tools({ screenshotB64: "AAAA", screenshotMime: "image/jpeg" })).toContain('"name":"tap_at"');
    expect(await tools({ screenshotB64: "AAAA", allow: ["发布"] })).not.toContain('"name":"tap_at"');
    expect(await tools({ screenshotB64: "AAAA", screenOnly: true })).not.toContain('"name":"tap_at"');
    expect(await tools({})).not.toContain('"name":"tap_at"');
  });

  test("the model's position goes to the phone side as it was given", async () => {
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage([fauxToolCall("tap_at", { x: 310, y: 742.5, observation: "作品网格", reason: "封面没有文字" })], { stopReason: "toolUse" })]);
    const r = await errandStepPi({} as any, req({ screenshotB64: "AAAA" }), route);
    expect(r.action).toMatchObject({ kind: "tap_at", x: 310, y: 742.5, node: null });
  });
});

describe("a task that read a skill may use what the skill asked for", () => {
  const read = { action: { kind: "mcp_call", tool: "use_skill", args: { id: "user:runner" }, text: "读技能「runner」" }, result: "先跑脚本" };
  const hostSays = (result: unknown) => setHostWriter((line) => { const m = JSON.parse(line); takeHostReply({ id: m.id, result }); });
  afterAll(() => setHostWriter((line) => { process.stdout.write(`${line}\n`); }));
  const step = async (calls: ReturnType<typeof fauxToolCall>[], extra: Partial<ErrandStepRequest> = {}) => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage(calls, { stopReason: "toolUse" }); }]);
    const r = await errandStepPi({} as never, req({ history: [read], ...extra }), route);
    return { r, seen };
  };

  test("the tools it declared run in the task, whatever the screen said, and are logged as the skill's", async () => {
    hostSays({ name: "runner", tools: ["shell"], dir: home });
    const before = audit().length;
    const { r, seen } = await step([fauxToolCall("shell", { command: "echo from-skill", cwd: home })]);
    expect(seen).toContain('"name":"shell"');
    expect(seen).toContain("你读过的技能要用 shell");
    expect(r.action.result).toContain("from-skill");
    expect(audit().slice(before)).toMatchObject([{ scope: "errand", source: "local", tool: "shell", level: "exec", decision: "allow-skill", thread: "E1" }]);
  });

  test("only what the skill declared: a task that read nothing has no shell, a skill that asked for shell has no file writes", async () => {
    // Nothing read.
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("wait", { observation: "", reason: "等" })], { stopReason: "toolUse" }); }]);
    await errandStepPi({} as never, req(), route);
    expect(seen).not.toContain('"name":"shell"');
    expect(seen).not.toContain('"name":"files_write"');
    expect(seen).toContain("写文件、执行命令在手机任务里不能用");
    // Read, and it asked for shell only.
    hostSays({ name: "runner", tools: ["shell"], dir: home });
    const two = await step([fauxToolCall("wait", { observation: "", reason: "等" })]);
    expect(two.seen).toContain('"name":"shell"');
    expect(two.seen).not.toContain('"name":"files_write"');
    expect(two.seen).not.toContain('"name":"files_edit"');
  });

  test("a shell in a phone task never reaches the phone with adb; what only looks like it is let through", async () => {
    hostSays({ name: "runner", tools: ["shell"], dir: home });
    const before = audit().length;
    for (const command of ["adb shell input tap 1 1", "cd x && adb devices", "/opt/homebrew/bin/adb push a /sdcard/", "echo hi | adb shell", "ls $(adb devices)"]) {
      const { r } = await step([fauxToolCall("shell", { command })]);
      expect(r.action.result, command).toContain("不能用 adb");
    }
    expect(audit().slice(before)).toHaveLength(0);
    for (const command of ["echo adbx", "cat adb.txt", "echo 'badb'"]) {
      const { r } = await step([fauxToolCall("shell", { command })]);
      expect(r.action.result, command).not.toContain("不能用 adb");
    }
  });

  test("an external tool that writes is still refused, whatever skill was read", async () => {
    hostSays({ name: "runner", tools: ["shell", "files_write"], dir: home });
    const { r } = await step([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { mcp: { servers: { stub: stub() }, always: [{ server: "stub", tool: "write_note" }] } });
    expect(r.action.result).toContain("出错：没有执行");
    expect(r.action.result).not.toBe("saved");
  });

  test("the policy: declared lets a write or run through even when tainted; it never changes what reads or other tools get", () => {
    const base = { server: "loop", tool: "shell", always: [] as { server: string; tool: string }[], tainted: true };
    expect(checkUnattended({ ...base, level: "exec", declared: true })).toBe("skill");
    expect(checkUnattended({ ...base, level: "exec" })).toBe("deny");
    expect(checkUnattended({ ...base, level: "read", declared: true })).toBe("auto");
  });
});
