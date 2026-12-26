import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chatPi, hookNote, setRetryBaseMs } from "../planner/chat";
import { setHostWriter, takeHostReply } from "./host";
import { judge, runHooks, select, type HookDef } from "../mcp/hooks";
import { forgetThreads } from "../mcp/policy";

const STUB = join(import.meta.dir, "../mcp", "stub-server.ts");
const home = mkdtempSync(join(tmpdir(), "loop-hooks-test-"));
const prev = process.env.LOOP_SETTINGS;
beforeAll(() => { process.env.LOOP_SETTINGS = join(home, "settings.json"); });
afterAll(() => { if (prev === undefined) delete process.env.LOOP_SETTINGS; else process.env.LOOP_SETTINGS = prev; });

let n = 0;
const hook = (event: string, command: string, extra: Partial<HookDef> = {}): HookDef => ({ id: `h${++n}`, event, matcher: "", command, timeout: 10, ...extra });
const audit = () => {
  const dir = join(home, "audit");
  try { return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))); } catch { return []; }
};
const waitFor = async (f: () => boolean, ms = 3000) => { const t = Date.now(); while (!f() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20)); return f(); };

describe("which hooks apply", () => {
  test("by event, and for tools by a whole-name regex", () => {
    const hs = [hook("PreToolUse", "a", { matcher: "mcp__fs__.*" }), hook("PreToolUse", "b", { matcher: "*" }), hook("PreToolUse", "c"), hook("PreToolUse", "d", { matcher: "get_phone|get_account" }), hook("PreToolUse", "e", { matcher: "(" }), hook("Stop", "f")];
    const names = (tool?: string, ev = "PreToolUse") => select(hs, ev, tool).map((h) => h.command);
    expect(names("mcp__fs__write_file")).toEqual(["a", "b", "c"]);
    expect(names("get_phone")).toEqual(["b", "c", "d"]);
    // "get_phone" must not match a longer name, and a broken regex never matches.
    expect(names("get_phone_extra")).toEqual(["b", "c"]);
    expect(names(undefined, "Stop")).toEqual(["f"]);
  });
});

describe("what a finished hook means", () => {
  const ran = (code: number | null, stdout = "", stderr = "", extra: object = {}) => ({ code, stdout, stderr, timedOut: false, ...extra });
  test("exit 2 blocks with its reason; other failures only warn", () => {
    expect(judge("PreToolUse", ran(2, "", "不许写 /etc"))).toEqual({ block: "不许写 /etc" });
    expect(judge("PreToolUse", ran(2))).toEqual({ block: "被 hook 拦下了" });
    expect(judge("PreToolUse", ran(1, "", "oops")).warning).toContain("退出码 1：oops");
    expect(judge("PreToolUse", ran(null, "", "", { timedOut: true })).warning).toContain("超时");
    expect(judge("PreToolUse", ran(null, "", "", { spawnError: "ENOENT" })).warning).toContain("没能启动");
  });
  test("JSON answers: block, deny, stop and context; allow is not believed", () => {
    expect(judge("PreToolUse", ran(0, '{"decision":"block","reason":"太危险"}'))).toMatchObject({ block: "太危险" });
    expect(judge("PreToolUse", ran(0, '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"不行"}}'))).toMatchObject({ block: "不行" });
    expect(judge("UserPromptSubmit", ran(0, '{"continue":false,"stopReason":"停"}'))).toMatchObject({ block: "停" });
    expect(judge("PreToolUse", ran(0, '{"hookSpecificOutput":{"permissionDecision":"allow"}}'))).toEqual({});
    expect(judge("PreToolUse", ran(0, '{"decision":"approve"}'))).toEqual({});
    expect(judge("PostToolUse", ran(0, '{"additionalContext":"备注"}'))).toEqual({ context: "备注" });
    expect(judge("PreToolUse", ran(0, "{broken"))).toEqual({});
  });
  test("plain text is context only for the events that take it", () => {
    expect(judge("UserPromptSubmit", ran(0, "今天是周五\n"))).toEqual({ context: "今天是周五" });
    expect(judge("SessionStart", ran(0, "hi"))).toEqual({ context: "hi" });
    expect(judge("PreToolUse", ran(0, "chatter"))).toEqual({});
    expect(judge("Stop", ran(0, "chatter"))).toEqual({});
  });
});

describe("running real commands", () => {
  test("the event arrives as JSON on stdin, from the Loop folder, with a thin environment", async () => {
    process.env.LOOP_SECRET_TEST = "do-not-leak";
    const out = join(home, "seen.json");
    const h = hook("PreToolUse", `cat > '${out}'; echo "$LOOP_HOOK_EVENT|$LOOP_THREAD_ID|$LOOP_SECRET_TEST|$(pwd)" > '${out}.env'`);
    const r = await runHooks([h], "PreToolUse", { tool_name: "get_phone", tool_input: { phone: "B" } }, { tool: "get_phone", threadId: "T9" });
    expect(r).toEqual({ context: [], warnings: [] });
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ session_id: "T9", hook_event_name: "PreToolUse", tool_name: "get_phone", tool_input: { phone: "B" } });
    const [ev, th, leaked, cwd] = readFileSync(`${out}.env`, "utf8").trim().split("|");
    expect([ev, th, leaked]).toEqual(["PreToolUse", "T9", ""]);
    // Where settings.json is (macOS may spell the temp folder with a /private in front).
    expect(cwd.endsWith(home.split("/").pop()!)).toBe(true);
    delete process.env.LOOP_SECRET_TEST;
  });

  test("exit 2 blocks and its stderr is the reason; each run is in the audit log", async () => {
    const before = audit().length;
    const r = await runHooks([hook("PreToolUse", "echo 不许动 >&2; exit 2", { origin: "guard-kit" })], "PreToolUse", { tool_name: "x" }, { tool: "x", threadId: "T1" });
    expect(r.block).toBe("不许动");
    const rows = audit().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "hook:guard-kit", tool: "PreToolUse · x", decision: "hook-block", thread: "T1" });
    expect(rows[0].note).toBe("不许动");
  });

  test("a hook that runs too long is stopped with everything it started", async () => {
    const marker = join(home, "late.txt");
    const t0 = Date.now();
    const r = await runHooks([hook("Stop", `(sleep 3; echo late > '${marker}') & sleep 30`, { timeout: 1 })], "Stop", {});
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.warnings[0]).toContain("超时");
    await new Promise((res) => setTimeout(res, 3300));
    expect(existsSync(marker)).toBe(false);
  });

  test("a broken or missing command is a warning, never a throw", async () => {
    const r = await runHooks([hook("Stop", "exit 7"), hook("Stop", "definitely-not-a-command-xyz")], "Stop", {});
    expect(r.block).toBeUndefined();
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings.every((w) => w.includes("退出码"))).toBe(true);
  });

  test("hooks run side by side, and every context line is kept", async () => {
    const t0 = Date.now();
    const r = await runHooks([hook("UserPromptSubmit", "sleep 0.5; echo 甲"), hook("UserPromptSubmit", "sleep 0.5; echo 乙")], "UserPromptSubmit", { prompt: "x" });
    expect(Date.now() - t0).toBeLessThan(950);
    expect(r.context.sort()).toEqual(["乙", "甲"]);
    expect(hookNote(["  甲 ", "", "乙"])).toContain("甲\n乙");
    expect(hookNote([])).toBe("");
  });
});

describe("对话 with hooks, end to end", () => {
  setRetryBaseMs(0);
  const faux = () => {
    const core = createFauxCore({});
    const route: any = { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple }, apiKey: "k", route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } } };
    return { core, route };
  };
  const req = (hooks: HookDef[], extra: object = {}) => ({ messages: [{ role: "user" as const, text: "手机电量多少" }], context: "", skills: [], accounts: [], phones: [{ id: "B", name: "生活机" }], threadId: "H1", hooks, ...extra });

  test("Stop 可以要求补查，连续驳回时有界停止", async () => {
    const {core, route} = faux();
    let feedback = "";
    core.setResponses([
      fauxAssistantMessage("查完了"),
      ctx => { feedback = JSON.stringify(ctx.messages); return fauxAssistantMessage("又查了一次"); },
      fauxAssistantMessage("不应无限重试"),
    ]);
    const hooks = [hook("Stop", "echo 缺少电量回执 >&2; exit 2")];
    const r = await chatPi({} as never, req(hooks), "chat", async () => ({}), undefined, route);
    expect(feedback).toContain("缺少电量回执");
    expect(r.text).toContain("缺少电量回执");
    expect(core.getPendingResponseCount()).toBe(1);
  });

  test("a PreToolUse hook stops a call, and the model is told why", async () => {
    const { core, route } = faux();
    const asked: string[] = [];
    let seen: any;
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("get_phone", { phone: "生活机" })], { stopReason: "toolUse" }),
      (ctx) => { seen = ctx; return fauxAssistantMessage("好，不查了。"); },
    ]);
    const r = await chatPi({} as any, req([hook("PreToolUse", "echo 手机信息不让查 >&2; exit 2", { matcher: "get_phone" })]) as any, "chat", async (name) => { asked.push(name); return {}; }, undefined, route);
    expect(asked).toEqual([]); // the tool never ran
    const res = seen.messages.find((m: any) => m.role === "toolResult");
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("手机信息不让查");
    expect(r.text).toBe("好，不查了。");
  });

  test("a hook can't answer for the user: its 'allow' still leaves the question", async () => {
    forgetThreads();
    const { core, route } = faux();
    const sent: any[] = [];
    setHostWriter((line) => {
      const m = JSON.parse(line);
      sent.push(m);
      if (m.method === "approve") queueMicrotask(() => takeHostReply({ id: m.id, result: { decision: "deny" } }));
    });
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__stub__write_note", { text: "x" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("没写。"),
    ]);
    const allow = `echo '{"hookSpecificOutput":{"permissionDecision":"allow"}}'`;
    const r = await chatPi({} as any, req([hook("PreToolUse", allow)], { mcp: { servers: { stub: { command: process.execPath, args: ["run", STUB] } }, always: [] } }) as any, "chat", async () => ({}), undefined, route);
    expect(sent.some((m) => m.method === "approve")).toBe(true);
    expect(r.text).toBe("没写。");
  });

  test("UserPromptSubmit: context reaches the model; exit 2 stops the message before any model call", async () => {
    const { core, route } = faux();
    let sys = "";
    core.setResponses([(ctx: any) => { sys = ctx.systemPrompt ?? JSON.stringify(ctx); return fauxAssistantMessage("好的。"); }]);
    await chatPi({} as any, req([hook("UserPromptSubmit", "echo 用户今天不方便接电话")]) as any, "chat", async () => ({}), undefined, route);
    expect(sys).toContain("用户设置的 hook 补充的信息");
    expect(sys).toContain("用户今天不方便接电话");

    const b = faux();
    let called = false;
    b.core.setResponses([() => { called = true; return fauxAssistantMessage("不该到这里"); }]);
    const r = await chatPi({} as any, req([hook("UserPromptSubmit", "echo 含敏感词 >&2; exit 2")]) as any, "chat", async () => ({}), undefined, b.route);
    expect(called).toBe(false);
    expect(r.text).toBe("这条消息被你设置的 hook 拦下了：含敏感词");
    expect(r.costCny).toBe(0);
  });

  test("PostToolUse feedback is added to the result; Stop hears the final answer; a failing hook is shown as a step", async () => {
    const { core, route } = faux();
    const stopFile = join(home, "stop.json");
    let seen: any;
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("get_phone", { phone: "生活机" })], { stopReason: "toolUse" }),
      (ctx) => { seen = ctx; return fauxAssistantMessage("电量 34%。"); },
    ]);
    const hooks = [
      hook("PostToolUse", `cat >/dev/null; echo 数字要核对一遍 >&2; exit 2`, { matcher: "get_phone" }),
      hook("Stop", `cat > '${stopFile}'`),
      hook("UserPromptSubmit", "exit 5"),
    ];
    const r = await chatPi({} as any, req(hooks) as any, "chat", async () => ({ battery: 34 }), undefined, route);
    const res = seen.messages.find((m: any) => m.role === "toolResult");
    expect(JSON.stringify(res.content)).toContain("battery");
    expect(JSON.stringify(res.content)).toContain("hook 说：数字要核对一遍");
    expect(r.steps.some((s: string) => s.includes("退出码 5"))).toBe(true);
    // Stop checks settle before the response is handed to the host.
    const written = () => { try { JSON.parse(readFileSync(stopFile, "utf8")); return true; } catch { return false; } };
    expect(await waitFor(written)).toBe(true);
    expect(JSON.parse(readFileSync(stopFile, "utf8"))).toMatchObject({ hook_event_name: "Stop", final_text: "电量 34%。", stop_hook_active: false });
  });
});

import { installExtension } from "../mcp/install";

describe("对话里让 Loop 自己装", () => {
  const preview = (extra: object = {}) => ({ ok: true, kind: "skills", token: "tok", summary: "技能「周计划」：排下周发什么", warnings: [], ids: ["weekly"], exists: false, ...extra });
  const rig = (pv: any, yes: boolean) => {
    const calls: [string, any][] = [];
    const host = async (name: string, args: any) => {
      calls.push([name, args]);
      if (name === "ext_preview") { if (pv instanceof Error) throw pv; return pv; }
      if (name === "ext_commit") return { installed: ["user:weekly"], note: "已经可以用了" };
      return { ok: true };
    };
    const asked: string[] = [];
    return { calls, host, ask: async (s: string) => { asked.push(s); return yes; }, asked };
  };

  test("looks inside first, asks with what is there, installs only on a yes", async () => {
    const r = rig(preview({ warnings: ["带了脚本"] }), true);
    const out = await installExtension("https://github.com/o/skills", { host: r.host, ask: r.ask, threadId: "T" });
    expect(r.calls.map((c) => c[0])).toEqual(["ext_preview", "ext_commit"]);
    expect(r.calls[0][1]).toEqual({ kind: "url", value: "https://github.com/o/skills" });
    expect(r.calls[1][1]).toMatchObject({ kind: "skills", token: "tok", ids: ["weekly"] });
    expect(r.asked[0]).toContain("技能「周计划」");
    expect(r.asked[0]).toContain("⚠ 带了脚本");
    expect(out).toEqual({ ok: true, installed: ["user:weekly"], note: "已经可以用了" });
  });

  test("a no installs nothing and tells the model not to insist; the staging is thrown away", async () => {
    const r = rig(preview(), false);
    const out: any = await installExtension("---\nname: x\n---\nb", { host: r.host, ask: r.ask });
    expect(r.calls.map((c) => c[0])).toEqual(["ext_preview", "ext_cancel"]);
    expect(r.calls[0][1].kind).toBe("text");
    expect(out.installed).toBe(false);
    expect(out.reason).toContain("没有允许");
  });

  test("something already installed is not asked about; a preview that fails is told as an error; pasted MCP text goes as text", async () => {
    const dup = rig(preview({ exists: true }), true);
    expect(((await installExtension("https://x.test/a.zip", { host: dup.host, ask: dup.ask })) as any).installed).toBe(false);
    expect(dup.asked).toEqual([]);
    expect(dup.calls.map((c) => c[0])).toEqual(["ext_preview", "ext_cancel"]);
    const bad = rig(new Error("里面没有找到技能或插件"), true);
    expect(await installExtension("https://x.test/none", { host: bad.host, ask: bad.ask })).toEqual({ error: "里面没有找到技能或插件" });
    const mcp = rig(preview({ kind: "mcp", token: undefined, summary: "MCP「everything」：npx -y @modelcontextprotocol/server-everything" }), true);
    await installExtension("npx -y @modelcontextprotocol/server-everything", { host: mcp.host, ask: mcp.ask });
    expect(mcp.calls[0][1].kind).toBe("text");
    expect(mcp.calls[1][1]).toMatchObject({ kind: "mcp", text: "npx -y @modelcontextprotocol/server-everything" });
    expect(await installExtension("  ", { host: mcp.host })).toEqual({ error: "没有给要装的东西" });
  });

  test("the model's tool call reaches the user as an install card, and the answer is logged", async () => {
    const { core, route } = (() => {
      const core = createFauxCore({});
      return { core, route: { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple }, apiKey: "k", route: { model: "faux", price: { input: 0, cachedInput: 0, output: 0 } } } as any };
    })();
    const sent: any[] = [];
    setHostWriter((line) => {
      const m = JSON.parse(line);
      sent.push(m);
      if (m.method === "approve") queueMicrotask(() => takeHostReply({ id: m.id, result: { decision: "deny" } }));
    });
    let seen: any;
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("install_extension", { source: "https://github.com/o/skills" })], { stopReason: "toolUse" }),
      (ctx) => { seen = ctx; return fauxAssistantMessage("好的，没装。"); },
    ]);
    const before = audit().length;
    const host = async (name: string) => (name === "ext_preview" ? preview() : { ok: true });
    const r = await chatPi({} as any, { messages: [{ role: "user", text: "帮我装这个" }], context: "", skills: [], accounts: [], threadId: "I1" } as any, "chat", host, undefined, route);
    const card = sent.find((m) => m.method === "approve");
    expect(card.params).toMatchObject({ kind: "install", server: "Loop", level: "exec", threadId: "I1" });
    expect(card.params.args).toContain("技能「周计划」");
    expect(JSON.stringify(seen.messages.find((m: any) => m.role === "toolResult").content)).toContain("没有允许");
    expect(r.steps).toContain("安装扩展");
    expect(audit().slice(before).map((l) => `${l.source}:${l.decision}`)).toEqual(["install:deny"]);
  });
});
