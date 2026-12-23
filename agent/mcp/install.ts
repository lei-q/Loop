/**
 * 对话里让 Loop 自己装: the model may install a skill, a plugin or an MCP server for the user, but
 * only the way the user would: Loop looks inside first (nothing is saved), shows what is there
 * and what would run, and installs only when the user says yes. Installing is asked every time:
 * "for this topic" and "for good" don't exist for it.
 */
import { callHost } from "../src/host";
import { writeAudit } from "./audit";

export type Host = (name: string, args: unknown) => Promise<any>;
const viaLoop: Host = (name, args) => callHost("tool", { name, args });

/** Ask the user about an install (Loop shows the card). Only a clear yes counts. */
export type InstallAsker = (summary: string, threadId?: string) => Promise<boolean>;
export const askInstall: InstallAsker = async (summary, threadId) => {
  try {
    const r = await callHost("approve", { kind: "install", server: "Loop", tool: "安装", level: "exec", args: summary, threadId }, 5 * 60_000 + 5_000);
    return r?.decision === "once" || r?.decision === "thread" || r?.decision === "always";
  } catch {
    return false;
  }
};

const isLink = (s: string) => /^(https?:\/\/|git@|ssh:\/\/)/i.test(s.trim());

/** The result goes back to the model as the tool's answer (errors too: it can explain them). */
export async function installExtension(source: string, o: { host?: Host; ask?: InstallAsker; threadId?: string } = {}): Promise<Record<string, unknown>> {
  const host = o.host ?? viaLoop;
  const ask = o.ask ?? askInstall;
  const value = source.trim();
  if (!value) return { error: "没有给要装的东西" };
  let pv: any;
  try {
    pv = await host("ext_preview", { kind: isLink(value) ? "url" : "text", value });
  } catch (e) {
    return { error: (e as Error).message };
  }
  const summary = [pv.summary, ...(pv.warnings ?? []).map((w: string) => `⚠ ${w}`)].filter(Boolean).join("\n");
  const log = (decision: string, note = "") => writeAudit({ thread: o.threadId, scope: "chat", source: "install", tool: `安装${pv.kind ?? ""}`, level: "exec", args: { source: value.slice(0, 200) }, decision, note });
  if (pv.exists) {
    if (pv.token) await host("ext_cancel", { token: pv.token }).catch(() => {});
    log("blocked", "已经装过");
    return { installed: false, reason: "已经装过同名的了。要换成新的，请用户先在设置里删掉旧的" };
  }
  if (!(await ask(summary, o.threadId))) {
    if (pv.token) await host("ext_cancel", { token: pv.token }).catch(() => {});
    log("deny");
    return { installed: false, reason: "用户没有允许安装。不要再试，告诉用户可以自己在「设置」里安装" };
  }
  try {
    const r = await host("ext_commit", { kind: pv.kind, token: pv.token, ids: pv.ids, text: value });
    log("allow-once", (r.installed ?? []).join("、"));
    return { ok: true, ...r };
  } catch (e) {
    log("blocked", (e as Error).message);
    return { error: (e as Error).message };
  }
}
