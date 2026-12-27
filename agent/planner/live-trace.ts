import type { ChatRequest } from "./chat";
import type { Step } from "./skill-trace";
import type { TraceEvent } from "../../shared/live-trace";
import { notifyHost } from "../src/host";
import { createHash } from "node:crypto";

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const id = (v: unknown) =>
  typeof v === "string" &&
  /^[\p{L}\p{N}_.:/-]{1,100}$/u.test(v) &&
  !/[:/]\/|\d{8}|^\/|\.\.|sk-|token=|bearer/i.test(v)
    ? v
    : "unknown";
// Only a bounded text excerpt in a separately granted session. Never stringify arbitrary objects.
export function excerpt(v: unknown) {
  if (typeof v !== "string" || !v.trim()) return undefined;
  if (
    /password|passphrase|api.?key|cookie|secret|token|authorization|bearer|密码|密钥|验证码|私钥|口令|sk-|-----BEGIN|data:|[\x00-\x08]/i.test(
      v,
    )
  )
    return "［已隐藏］";
  return v
    .slice(0, 800)
    .replace(/(?:https?:\/\/|[a-z]:[\\/]|~?\/|\\\\)\S+|\S+@\S+|[\w-]{20,}|\+?\d[\d .()-]{5,}\d/gi, "［已隐藏］")
    .replace(/\s+/g, " ")
    .slice(0, 180);
}
export function observer(req: ChatRequest, send = notifyHost) {
  const ticket = req.liveTrace;
  if (!ticket) return;
  let n = 0;
  const deep = ticket.level === "deep";
  const declarations = new Map<string, unknown>();
  const list = (items: unknown) =>
    Array.isArray(items) ? { catalog: items.slice(0, 250).map(id), partial: items.length > 250 } : {};
  const calls = new Map<string, { span: string; at: number }>();
  const known = [...(req.aiSkills ?? []), ...(req.skillCatalog ?? [])];
  const source = (name: string) => {
    const s = record(known.find((x) => x.id === name)).source;
    return typeof s === "string" ? id(s) : undefined;
  };
  function emit(e: Omit<TraceEvent, "run" | "at" | "order" | "span"> & { span?: string; link?: string }) {
    if (Date.now() > ticket!.until || n > 1000) return;
    if (n === 1000) e = { kind: "gap", name: "overflow", state: "stopped" };
    n++;
    try {
      send("trace_event", {
        capture: ticket!.id,
        run: ticket!.run,
        at: Date.now(),
        order: n,
        span: "s" + n,
        parent: "root",
        ...e,
      });
    } catch {
      /* Observability cannot interrupt execution. */
    }
  }
  function policy(step: Step, text: string, reason?: string) {
    const target = reason?.startsWith("当前消息匹配")
      ? "current"
      : reason?.startsWith("近期消息匹配")
        ? "recent"
        : step.id.startsWith("xhs.data.")
          ? "route"
          : undefined;
    emit({
      kind: step.kind === "skill" ? "skill" : step.kind === "selected" ? "selected" : "policy",
      name: id(step.id),
      target,
      state: "loaded",
      source: step.kind === "selected" || step.kind === "skill" ? source(step.id) : step.phase,
      ...(step.kind === "selected" ? list(req.aiSkills?.find((s) => s.id === step.id)?.tools) : {}),
      rev: step.rev,
      chars: step.chars,
      preview: deep ? excerpt(reason ? reason + " · " + text : text) : undefined,
    });
  }
  function catalog(names: string[]) {
    emit({
      kind: "catalog",
      name: "skills",
      state: "offered",
      catalog: names.slice(0, 250).map(id),
      partial: names.length > 250,
    });
  }
  function start(key: string, name: string, args: unknown) {
    const a = record(args);
    const span = "s" + (n + 1);
    calls.set(key, { span, at: Date.now() });
    const target = ["use_skill", "skill_file"].includes(name)
      ? known.find((k) => k.id === a.id)?.id
      : name === "run_skill"
        ? req.skills.find((k) => k.id === a.skill)?.id
        : undefined;
    emit({
      kind: "tool",
      name: id(name),
      state: "start",
      span,
      target: target ? id(target) : undefined,
      preview: deep ? excerpt(a.goal ?? a.query) : undefined,
    });
  }
  function end(key: string, name: string, result: unknown, step: Step) {
    const call = calls.get(key);
    calls.delete(key);
    const r = record(result);
    const link =
      name === "computer_task"
        ? r.computerTaskId
        : ["phone_task", "run_sma"].includes(name)
          ? r.errandId
          : name === "run_skill"
            ? r.runId
            : undefined;
    const span = call?.span ?? "s" + (n + 1);
    emit({
      kind: "tool",
      name: id(name),
      span,
      state: step.status === "failed" ? "failed" : step.status === "pending" ? "pending" : "called",
      ms: call ? Math.max(0, Date.now() - call.at) : undefined,
      link: typeof link === "string" ? link : undefined,
      preview: deep ? excerpt(r.status ?? r.note ?? r.error) : undefined,
    });
    if (["skill", "file", "script", "flow"].includes(step.kind)) {
      emit({
        kind: step.kind as "skill" | "file" | "script" | "flow",
        parent: span,
        name: id(step.id),
        state: step.status ?? "called",
        source: source(step.id),
        rev: step.rev,
        ...(step.kind === "skill" ? list(r.tools ?? declarations.get(step.id)) : {}),
        chars: typeof r.instructions === "string" ? r.instructions.length : undefined,
        preview: deep ? excerpt(r.instructions) : undefined,
      });
    }
    if (
      ["search_memory", "recall", "add_memory", "remember_about_user", "delete_memory", "update_persona"].includes(
        name,
      )
    ) {
      const matches = r.matches ?? r.memories;
      emit({
        kind: "memory",
        parent: span,
        name: id(name),
        state: step.status ?? "called",
        hits: Array.isArray(matches) ? matches.length : undefined,
      });
      if (Array.isArray(matches))
        for (const item of matches.slice(0, 30)) {
          const x = record(item);
          if (typeof x.id === "string")
            emit({
              kind: "memory",
              parent: span,
              name: id(x.kind),
              state: "loaded",
              rev: fingerprint(x.id),
              source: id(x.scope),
              preview: deep ? excerpt(x.text) : undefined,
            });
        }
    }
  }
  function finish(usage: { inputTokens: number; outputTokens: number }, text: string) {
    emit({
      kind: "model",
      name: "usage",
      state: "done",
      input: usage.inputTokens,
      output: usage.outputTokens,
      preview: deep ? excerpt(text) : undefined,
    });
  }
  const fingerprint = (s: string) =>
    createHash("sha256")
      .update(ticket.run + s)
      .digest("hex")
      .slice(0, 10);
  const user = req.messages.at(-1)?.text;
  emit({
    kind: "context",
    name: req.wake ? "wake" : "input",
    state: "loaded",
    chars: user?.length,
    preview: deep && !req.wake ? excerpt(user?.split(/【关联资料|\n（附件：/)[0]) : undefined,
  });
  for (const [name, text] of [
    ["context", req.context],
    ["summary", req.threadSummary],
    ["plan", req.plan],
  ]) {
    if (name && text)
      emit({
        kind: "context",
        name,
        state: "loaded",
        chars: text.length,
        rev: fingerprint(text),
        preview: deep ? excerpt(text) : undefined,
      });
  }
  for (const x of (req.context ?? "").matchAll(
    /^  · \[(偏好|关于你|经验|规矩|记忆)·[^\]\n]+\] (.+)（id ([^）\n]+)）$/gm,
  )) {
    emit({
      kind: "memory",
      name: x[1],
      source: "context",
      state: "loaded",
      rev: fingerprint(x[3]),
      preview: deep ? excerpt(x[2]) : undefined,
    });
  }
  return {
    start,
    end,
    policy,
    catalog,
    finish,
    available: (tools: string[]) =>
      emit({ kind: "context", name: "initial_tools", state: "offered", ...list(tools) }),
    declare: (skill: string, tools: unknown) => declarations.set(skill, tools),
    model: (name: string) => emit({ kind: "model", name: id(name), state: "called" }),
  };
}
