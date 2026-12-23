/**
 * How risky a tool is, and whether it may run now. Reading is let through; writing and running
 * programs are asked about, once per call, per topic, or for good (the user's pick).
 */
export type Level = "read" | "write" | "exec";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export const LEVEL_LABEL: Record<Level, string> = { read: "只读", write: "写入", exec: "执行" };

const isLevel = (x: unknown): x is Level => x === "read" || x === "write" || x === "exec";

/**
 * The level of an MCP tool. The user's own say wins. Otherwise the server's hints, but only to
 * be stricter than nothing: a tool without hints is a write (a server may not tell the truth,
 * and silence is not "safe").
 */
export function levelOf(a: ToolAnnotations | undefined, override?: string): Level {
  if (isLevel(override)) return override;
  if (a?.readOnlyHint === true) return "read";
  if (a?.destructiveHint === true || a?.openWorldHint === true) return "exec";
  return "write";
}

export type Always = { server: string; tool: string }[];
export type Decision = "once" | "thread" | "always" | "deny";

const key = (server: string, tool: string) => `${server}\u0000${tool}`;
/** Tools allowed for the rest of a topic (kept in memory: a restart asks again). */
const threadAllowed = new Map<string, Set<string>>();

export function rememberForThread(threadId: string, server: string, tool: string) {
  if (!threadId) return;
  let s = threadAllowed.get(threadId);
  if (!s) threadAllowed.set(threadId, (s = new Set()));
  s.add(key(server, tool));
}

export function forgetThreads() {
  threadAllowed.clear();
}

/**
 * What to do with a call: let it through (`auto`, `thread`, `always`) or ask the user (`ask`).
 * `tainted`: the model has read text this turn that someone else wrote (the phone's screen, a
 * comment, a web page, a tool's answer). Whatever it now wants to write or run may be what that
 * text told it to, so it is asked every time, even for a tool allowed for good.
 */
export function check(o: { server: string; tool: string; level: Level; threadId?: string; always: Always; tainted?: boolean }): "auto" | "always" | "thread" | "ask" {
  if (o.level === "read") return "auto";
  if (o.tainted) return "ask";
  if (o.always.some((a) => a.server === o.server && a.tool === o.tool)) return "always";
  if (o.threadId && threadAllowed.get(o.threadId)?.has(key(o.server, o.tool))) return "thread";
  return "ask";
}

/** The arguments of a call for the approval card and the log: short, one line each. */
export function preview(args: unknown, max = 400): string {
  let s: string;
  try {
    s = typeof args === "string" ? args : JSON.stringify(args ?? {}, null, 0);
  } catch {
    s = String(args);
  }
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * A call made while nobody is there to ask (a task on the phone running by itself): reading goes
 * through; writing and running only when the user said yes for good beforehand. Anything else is
 * refused, not left waiting: a phone task must never hang on a question nobody sees.
 *
 * `declared`: a tool of this computer that a skill the task loaded asked for (`tools:` / `allowed-tools:`). Installing
 * the skill, and the task reading it, is the user's yes: it runs, screen text read meanwhile or not (`skill`).
 */
export function checkUnattended(o: { server: string; tool: string; level: Level; always: Always; tainted?: boolean; declared?: boolean }): "auto" | "always" | "skill" | "deny" {
  if (o.level === "read") return "auto";
  if (o.declared) return "skill";
  if (o.tainted) return "deny";
  return o.always.some((a) => a.server === o.server && a.tool === o.tool) ? "always" : "deny";
}
