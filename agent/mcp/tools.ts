/**
 * MCP tools for one chat turn, and the guard that decides whether each call may run.
 *
 * The model sees the tools as `mcp__<server>__<tool>`. A call to one is let through when it only
 * reads; writing and running things ask the user first (the answer: this once, for this topic, for
 * good, or no). Everything that went through here is written to the audit log.
 */
import { z } from "zod";
import { createMcpToolName, limitMcpContent, normalizeMcpInputSchema, toLlmContent } from "@earendil-works/pi-mcp";
import type { HarnessTool } from "../planner/harness";
import { callHost } from "../src/host";
import { writeAudit } from "./audit";
import { runHooks, type HookDef } from "./hooks";
import { mcp, type ServerCfg } from "./mcp";
import { LOCAL_SERVER } from "../computer/local/types";
import { check, checkUnattended, type Always, type Decision, type Level, LEVEL_LABEL, levelOf, preview, rememberForThread } from "./policy";

export interface McpRequest {
  servers: Record<string, ServerCfg>;
  always: Always;
}

/** What a model-facing tool name stands for. */
export interface ToolMeta {
  server: string;
  tool: string;
  level: Level;
}

export interface ApprovalAsk {
  server: string;
  tool: string;
  level: Level;
  args: string;
  threadId?: string;
  /** The model read text someone else wrote this turn: the arguments may come from it. */
  tainted?: boolean;
}

/** Ask the user (Loop shows a card and waits). No answer in five minutes is a no. */
export type Asker = (a: ApprovalAsk) => Promise<Decision>;

export const askLoop: Asker = async (a) => {
  const r = await callHost("approve", { kind: "tool", ...a }, 5 * 60_000 + 5_000);
  return (["once", "thread", "always", "deny"].includes(r?.decision) ? r.decision : "deny") as Decision;
};

const emptySchema = z.any();

/**
 * The tools of every server in the request (connecting in parallel). A server that doesn't
 * connect is left out and named in `problems`: the turn goes on without it.
 */
export async function mcpTools(req: McpRequest | undefined, taken: (name: string) => boolean = () => false): Promise<{ tools: HarnessTool[]; metas: Map<string, ToolMeta>; problems: string[] }> {
  const out = { tools: [] as HarnessTool[], metas: new Map<string, ToolMeta>(), problems: [] as string[] };
  // Connections are shared by the 对话 and the phone tasks, which run side by side: one asking for
  // other servers must not close what the other is using. A server that is removed, switched off
  // or changed is closed by Loop (`mcp_restart`), not here.
  const servers = Object.entries(req?.servers ?? {});
  const got = await Promise.all(servers.map(async ([name, cfg]) => {
    try {
      return { name, cfg, tools: await mcp.tools(name, cfg) };
    } catch (e) {
      return { name, cfg, error: (e as Error).message };
    }
  }));
  const names = new Set<string>();
  const isTaken = (n: string) => taken(n) || names.has(n);
  for (const g of got) {
    if ("error" in g) {
      out.problems.push(g.error!);
      continue;
    }
    for (const t of g.tools) {
      const name = createMcpToolName(g.name, t.name, isTaken);
      names.add(name);
      const level = levelOf(t.annotations, g.cfg.tools?.[t.name]);
      out.metas.set(name, { server: g.name, tool: t.name, level });
      out.tools.push({
        name,
        description: `[${g.name} · ${LEVEL_LABEL[level]}] ${t.description ?? t.title ?? t.name}`,
        schema: emptySchema,
        jsonSchema: normalizeMcpInputSchema(t.inputSchema),
        raw: true,
        execute: async (args: unknown, signal?: AbortSignal) => {
          const res = await mcp.call(g.name, g.cfg, t.name, (args ?? {}) as Record<string, unknown>, signal);
          const limited = await limitMcpContent(toLlmContent(res));
          return { content: limited.content, isError: res.isError === true };
        },
      });
    }
  }
  return out;
}

export interface Guard {
  before: (c: { id: string; name: string; args: unknown }) => Promise<{ block: true; reason: string } | undefined>;
  after: (c: { id: string; name: string; args: unknown; isError: boolean; bytes?: number; output?: string }) => Promise<{ feedback?: string } | void>;
}

/**
 * Tools whose answer is text somebody else wrote (a screen, a comment, a web page). After one of
 * them ran, the turn is tainted. Answers of MCP tools that only read count too (see `after`).
 */
const TAINT_SOURCES = new Set(["phone_screen", "phone_task", "phone_task_result", "web_search", "fetch_page"]);

const sourceOf = (m: ToolMeta) => (m.server === LOCAL_SERVER ? "local" : `mcp:${m.server}`);

/**
 * The guard for one turn. Hooks (PreToolUse / PostToolUse) see every tool call; the permission
 * check and the log are for calls to MCP tools and local tools (the names in `metas`) only, since
 * Loop's own tools have their own undo. `tainted`: the turn starts out tainted (a wake-up turn
 * begins with what a task read off a screen).
 */
export function makeGuard(metas: Map<string, ToolMeta>, o: { always: Always; threadId?: string; ask?: Asker; scope?: "chat" | "errand"; hooks?: HookDef[]; tainted?: boolean; readOnly?: boolean; onTaint?: (source:string) => void }): Guard {
  const ask = o.ask ?? askLoop;
  const scope = o.scope ?? "chat";
  const hooks = o.hooks ?? [];
  const started = new Map<string, { at: number; decision: string }>();
  let tainted = o.tainted ?? false;
  const log = (m: ToolMeta, decision: string, extra: { ms?: number; isError?: boolean; args: unknown; resultBytes?: number; note?: string }) =>
    writeAudit({ thread: o.threadId, scope, source: sourceOf(m), tool: m.tool, level: m.level, decision, ...extra, note: extra.note ?? (tainted && m.level !== "read" ? "tainted" : undefined) });
  return {
    before: async ({ id, name, args }) => {
      // Hooks first: they may stop the call before the user is even asked.
      if (hooks.length) {
        const h = await runHooks(hooks, "PreToolUse", { tool_name: name, tool_input: args }, { tool: name, threadId: o.threadId, scope });
        if (h.block) return { block: true, reason: `被你设置的 hook 拦下了：${h.block}。不要再试同样的调用，换个办法，或者告诉用户。` };
      }
      const m = metas.get(name);
      if (!m) return undefined;
      if (o.readOnly && m.level !== "read") return { block: true, reason: "当前只允许读取外部工具，不能执行写入或执行类调用。" };
      let how: string = check({ server: m.server, tool: m.tool, level: m.level, threadId: o.threadId, always: o.always, tainted });
      if (how === "ask") {
        // A hook may want to know someone is waiting for the user (to ping a phone, say).
        if (hooks.length) void runHooks(hooks, "Notification", { message: `Loop 想用 ${m.server} 的 ${m.tool}，在等你允许`, notification_type: "permission" }, { threadId: o.threadId, scope });
        let d: Decision;
        try {
          d = await ask({ server: m.server, tool: m.tool, level: m.level, args: preview(args), threadId: o.threadId, tainted: tainted || undefined });
        } catch {
          d = "deny";
        }
        if (d === "deny") {
          log(m, "deny", { args });
          return { block: true, reason: `用户没有允许这次调用（${m.server} 的 ${m.tool}）。不要再试，换个办法，或者告诉用户你本来想做什么。` };
        }
        if (d === "thread") rememberForThread(o.threadId ?? "", m.server, m.tool);
        how = d === "once" ? "allow-once" : d === "thread" ? "allow-thread" : "allow-always";
      } else {
        how = how === "auto" ? "auto" : how === "thread" ? "allow-thread" : "allow-always";
      }
      started.set(id, { at: Date.now(), decision: how });
      return undefined;
    },
    after: async ({ id, name, args, isError, bytes, output }) => {
      const m = metas.get(name);
      const s = started.get(id);
      if (m && s) {
        started.delete(id);
        log(m, s.decision, { args, ms: Date.now() - s.at, isError, resultBytes: bytes });
      }
      if (TAINT_SOURCES.has(name) || (m && m.server !== LOCAL_SERVER && m.level === "read")) {
        tainted = true;
        // Loop's own tools that write memory read this too (Turn.tainted).
        o.onTaint?.(TAINT_SOURCES.has(name) ? name : "mcp");
      }
      if (!hooks.length) return;
      const h = await runHooks(hooks, "PostToolUse", { tool_name: name, tool_input: args, tool_response: { isError, output: output ?? "" } }, { tool: name, threadId: o.threadId, scope });
      // What a PostToolUse hook says (exit 2, or a block) goes back to the model with the result.
      if (h.block) return { feedback: h.block };
    },
  };
}

/**
 * One MCP call made by a task on the phone. Nobody is there to ask, so only what the user allowed
 * beforehand runs (reads, and writes / runs they said "always" to); the rest is refused with a
 * reason the model can act on. Never throws: the answer is text for the model.
 */
export async function runUnattended(
  metas: Map<string, ToolMeta>,
  tools: HarnessTool[],
  name: string,
  args: unknown,
  /** `tainted`: the task has been reading a screen, whose text anyone may have written. */
  o: { always: Always; threadId?: string; tainted?: boolean; declared?: boolean },
): Promise<{ text: string; isError: boolean }> {
  const m = metas.get(name);
  const t = tools.find((x) => x.name === name);
  if (!m || !t) return { text: `没有这个工具：${name}`, isError: true };
  const log = (decision: string, extra: { ms?: number; isError?: boolean; resultBytes?: number } = {}) =>
    writeAudit({ thread: o.threadId, scope: "errand", source: sourceOf(m), tool: m.tool, level: m.level, decision, args, ...extra });
  const how = checkUnattended({ server: m.server, tool: m.tool, level: m.level, always: o.always, tainted: o.tainted, declared: o.declared });
  if (how === "deny") {
    log(o.tainted && m.level !== "read" ? "unattended-tainted" : "unattended-deny");
    return {
      text: o.tainted && m.level !== "read"
        ? `没有执行：「${m.server}」的「${m.tool}」是${LEVEL_LABEL[m.level]}类操作。手机任务是对着屏幕上的内容在跑，那些文字可能是别人写的，所以这里不执行写入和执行类操作，哪怕用户设过「始终允许」。换个办法；确实需要它，就用 ask 问用户，或 give_up 并说明。`
        : `没有执行：「${m.server}」的「${m.tool}」是${LEVEL_LABEL[m.level]}类操作，而手机任务是自己在跑，没有人能当场点允许。只有用户事先在「设置 → MCP」里选了「始终允许」的才能在这里用。换个办法；确实需要它，就用 ask 问用户，或 give_up 并说明。`,
      isError: true,
    };
  }
  const t0 = Date.now();
  try {
    const out = await t.execute(args);
    // An MCP tool answers `{ content, isError }` (`raw`); a tool of this computer answers a plain value.
    const r = t.raw ? (out as { content: { type: string; text?: string }[]; isError?: boolean }) : { content: [{ type: "text", text: JSON.stringify(out ?? null) }], isError: false };
    const text = r.content.map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type}]`)).join("\n").trim();
    log(how === "auto" ? "auto" : how === "skill" ? "allow-skill" : "allow-always", { ms: Date.now() - t0, isError: r.isError === true, resultBytes: text.length });
    return { text: text || "（没有返回内容）", isError: r.isError === true };
  } catch (e) {
    log(how === "auto" ? "auto" : how === "skill" ? "allow-skill" : "allow-always", { ms: Date.now() - t0, isError: true });
    return { text: (e as Error).message, isError: true };
  }
}
