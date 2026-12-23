/**
 * Hooks: shell commands the user (or a plugin) attached to points in the 对话. They run on this
 * computer with the user's rights and are described the way Claude Code's hooks are, so the same
 * scripts work:
 *
 * - the event goes to the command as JSON on stdin (`hook_event_name`, `tool_name`, `tool_input`, …);
 * - exit 0: fine (stdout is read for a JSON answer; for UserPromptSubmit / SessionStart plain
 *   text is added to what the model knows);
 * - exit 2: block (PreToolUse stops the call, UserPromptSubmit stops the message), stderr is the reason;
 * - any other exit code: a warning only, nothing is blocked.
 *
 * A hook that says "allow" is NOT believed: it cannot skip the question the user would be asked.
 * Every run is written to the audit log.
 */
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { writeAudit } from "./audit";
import { baseEnv } from "./mcp";

export interface HookDef {
  id: string;
  event: string;
  /** Regular expression on the tool name; empty or `*` = every tool. */
  matcher: string;
  command: string;
  /** Seconds. */
  timeout: number;
  origin?: string;
}

export interface HookOutcome {
  /** Why the thing the hook was about must not happen (set by exit 2, `decision: "block"`, a deny, or `continue: false`). */
  block?: string;
  /** Text for the model (UserPromptSubmit, SessionStart, `additionalContext`). */
  context: string[];
  /** Things worth telling the user: a hook failed or timed out. */
  warnings: string[];
}

const MAX_OUT = 64 * 1024;
export const hookDir = (): string => {
  const p = process.env.LOOP_SETTINGS;
  return p ? dirname(p) : process.cwd();
};

/** Hooks of an event that apply (for tool events, whose matcher fits the tool). */
export function select(hooks: HookDef[], event: string, tool?: string): HookDef[] {
  return hooks.filter((h) => {
    if (h.event !== event) return false;
    if (tool === undefined || !h.matcher || h.matcher === "*") return true;
    try {
      return new RegExp(`^(?:${h.matcher})$`).test(tool);
    } catch {
      return false;
    }
  });
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

function exec(command: string, input: unknown, timeoutSec: number, env: Record<string, string>): Promise<Ran> {
  return new Promise((resolve) => {
    const win = process.platform === "win32";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(win ? "cmd.exe" : "/bin/sh", win ? ["/d", "/s", "/c", command] : ["-c", command], {
        cwd: hookDir(),
        env: { ...baseEnv(), ...env },
        stdio: ["pipe", "pipe", "pipe"],
        // Its own process group, so a timeout takes the whole tree with it.
        detached: !win,
        windowsHide: true,
      });
    } catch (e) {
      return resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: (e as Error).message });
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    const finish = (r: Ran) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const kill = () => {
      try {
        if (!win && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutSec * 1000);
    child.stdout?.on("data", (d) => { if (stdout.length < MAX_OUT) stdout += d.toString(); });
    child.stderr?.on("data", (d) => { if (stderr.length < MAX_OUT) stderr += d.toString(); });
    child.on("error", (e) => finish({ code: null, stdout, stderr, timedOut, spawnError: e.message }));
    child.on("close", (code) => finish({ code, stdout, stderr, timedOut }));
    // A hook that doesn't read its input closes the pipe early: that is not an error.
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input));
  });
}

const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** What one finished hook says. */
export function judge(event: string, r: Ran): { block?: string; context?: string; warning?: string } {
  if (r.spawnError) return { warning: `hook 没能启动：${r.spawnError}` };
  if (r.timedOut) return { warning: "hook 超时，已停掉" };
  if (r.code === 2) return { block: short(r.stderr.trim() || r.stdout.trim() || "被 hook 拦下了") };
  if (r.code !== 0) return { warning: `hook 退出码 ${r.code}${r.stderr.trim() ? `：${short(r.stderr.trim(), 200)}` : ""}` };
  const out = r.stdout.trim();
  if (!out) return {};
  if (out.startsWith("{")) {
    try {
      const j = JSON.parse(out);
      const hso = j.hookSpecificOutput ?? {};
      const ctx = [hso.additionalContext, j.additionalContext].find((x) => typeof x === "string" && x.trim());
      if (j.decision === "block") return { block: short(String(j.reason ?? "被 hook 拦下了")), context: ctx };
      if (hso.permissionDecision === "deny") return { block: short(String(hso.permissionDecisionReason ?? j.reason ?? "被 hook 拒绝了")), context: ctx };
      if (j.continue === false) return { block: short(String(j.stopReason ?? "被 hook 叫停了")), context: ctx };
      // "allow" / "approve" are ignored on purpose: a hook can't answer for the user.
      return ctx ? { context: ctx } : {};
    } catch {
      return {};
    }
  }
  return event === "UserPromptSubmit" || event === "SessionStart" ? { context: out } : {};
}

/**
 * Run the hooks of an event (in parallel) and collect what they say. Never throws: a broken hook
 * is a warning, not a failed turn.
 */
export async function runHooks(hooks: HookDef[], event: string, input: Record<string, unknown>, o: { tool?: string; threadId?: string; scope?: "chat" | "errand" } = {}): Promise<HookOutcome> {
  const out: HookOutcome = { context: [], warnings: [] };
  const hs = select(hooks, event, o.tool);
  if (!hs.length) return out;
  const payload = { session_id: o.threadId ?? "", hook_event_name: event, cwd: hookDir(), ...input };
  await Promise.all(hs.map(async (h) => {
    const t0 = Date.now();
    const r = await exec(h.command, payload, h.timeout || 60, { LOOP_HOOK_EVENT: event, LOOP_THREAD_ID: o.threadId ?? "" });
    const j = judge(event, r);
    if (j.block && !out.block) out.block = j.block;
    if (j.context) out.context.push(j.context);
    if (j.warning) out.warnings.push(`${h.origin ? `插件 ${h.origin} 的 ` : ""}${j.warning}`);
    writeAudit({
      thread: o.threadId, scope: o.scope ?? "chat", source: `hook:${h.origin || "mine"}`, tool: o.tool ? `${event} · ${o.tool}` : event, level: "exec",
      args: { command: short(h.command, 120) }, decision: j.block ? "hook-block" : j.warning ? "hook-warn" : "hook-ok", ms: Date.now() - t0,
      isError: !!j.warning, note: short(j.block ?? j.warning ?? "", 200),
    });
  }));
  return out;
}
