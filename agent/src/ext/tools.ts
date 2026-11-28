/**
 * MCP tools for one chat turn, and the guard that decides whether each call may run.
 *
 * The model sees the tools as `mcp__<server>__<tool>`. A call to one is let through when it only
 * reads; writing and running things ask the user first (the answer: this once, for this topic, for
 * good, or no). Everything that went through here is written to the audit log.
 */
import { z } from "zod";
import { createMcpToolName, limitMcpContent, normalizeMcpInputSchema, toLlmContent } from "@earendil-works/pi-mcp";
import type { HarnessTool } from "../harness";
import { callHost } from "../host";
import { writeAudit } from "./audit";
import { runHooks, type HookDef } from "./hooks";
import { mcp, type ServerCfg } from "./mcp";
import { check, type Always, type Decision, type Level, LEVEL_LABEL, levelOf, preview, rememberForThread } from "./policy";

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
  const servers = Object.entries(req?.servers ?? {});
  await mcp.keepOnly(servers.map(([n]) => n));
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
 * The guard for one turn. Hooks (PreToolUse / PostToolUse) see every tool call; the permission
 * check and the log are for calls to MCP tools (the names in `metas`) only, since Loop's own tools
 * have their own undo.
 */
export function makeGuard(metas: Map<string, ToolMeta>, o: { always: Always; threadId?: string; ask?: Asker; scope?: "chat" | "errand"; hooks?: HookDef[] }): Guard {
  const ask = o.ask ?? askLoop;
  const scope = o.scope ?? "chat";
  const hooks = o.hooks ?? [];
  const started = new Map<string, { at: number; decision: string }>();
  const log = (m: ToolMeta, decision: string, extra: { ms?: number; isError?: boolean; args: unknown; resultBytes?: number; note?: string }) =>
    writeAudit({ thread: o.threadId, scope, source: `mcp:${m.server}`, tool: m.tool, level: m.level, decision, ...extra });
  return {
    before: async ({ id, name, args }) => {
      // Hooks first: they may stop the call before the user is even asked.
      if (hooks.length) {
        const h = await runHooks(hooks, "PreToolUse", { tool_name: name, tool_input: args }, { tool: name, threadId: o.threadId, scope });
        if (h.block) return { block: true, reason: `被你设置的 hook 拦下了：${h.block}。不要再试同样的调用，换个办法，或者告诉用户。` };
      }
      const m = metas.get(name);
      if (!m) return undefined;
      let how: string = check({ server: m.server, tool: m.tool, level: m.level, threadId: o.threadId, always: o.always });
      if (how === "ask") {
        // A hook may want to know someone is waiting for the user (to ping a phone, say).
        if (hooks.length) void runHooks(hooks, "Notification", { message: `Loop 想用 ${m.server} 的 ${m.tool}，在等你允许`, notification_type: "permission" }, { threadId: o.threadId, scope });
        let d: Decision;
        try {
          d = await ask({ server: m.server, tool: m.tool, level: m.level, args: preview(args), threadId: o.threadId });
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
      if (!hooks.length) return;
      const h = await runHooks(hooks, "PostToolUse", { tool_name: name, tool_input: args, tool_response: { isError, output: output ?? "" } }, { tool: name, threadId: o.threadId, scope });
      // What a PostToolUse hook says (exit 2, or a block) goes back to the model with the result.
      if (h.block) return { feedback: h.block };
    },
  };
}
