import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { redactText, type LensRun } from "../../../shared/lens";
import { location } from "./desktop-location";

export type PhoneStep = {
  at: number;
  kind: "工具提议" | "模型建议" | "引擎动作" | "任务步骤";
  name: string;
  status: string;
  guard?: string;
  reason?: string;
  ms?: number;
  changed?: boolean;
  source?: string;
  params?: Record<string, unknown>;
  call?: number;
  run?: string;
  exact?: boolean;
  seq?: number;
};
const tool =
  /^(?:phone_.+|run_sma(?:_.+)?|sma_.+|run_skill|prepare_task|adb_shell|tap_at|tap|long_press|swipe|drag|input|back|home|launch|wait)$/;
function suggested(run: LensRun, c: LensRun["calls"][number]) {
  if (run.mode !== "deep" || run.method !== "skill_step" || !c.text || c.decisions.length) return;
  try {
    const a = JSON.parse(c.text);
    if (a && safeName(a.kind)) return a;
  } catch {
    /* Incomplete model output is not an action. */
  }
}
export function phoneNames(run: LensRun) {
  return [
    ...new Set([
      ...run.events.filter((e) => e.name === "ActionRequested").map((e) => e.status),
      ...run.calls.flatMap((c) => c.decisions.filter((d) => tool.test(d.name)).map((d) => d.name)),
      ...run.calls.flatMap((c) => suggested(run, c)?.kind ?? []),
    ]),
  ] as string[];
}
export function phoneCount(run: LensRun) {
  return (
    run.events.filter((e) => e.name === "ActionRequested").length +
    run.calls.reduce((n, c) => n + c.decisions.filter((d) => tool.test(d.name)).length + Number(!!suggested(run, c)), 0)
  );
}
const redacted = (v: unknown) => (typeof v === "string" ? redactText(v).slice(0, 160) : undefined);
const safeName = (s: unknown) => (typeof s === "string" && /^[\w.:-]{1,120}$/.test(s) ? s : undefined);
// Only project operational fields. Never display typed text, shell command bodies,
// screenshots, arbitrary observations or the original event payload.
function params(raw: unknown, target?: unknown) {
  const out: Record<string, unknown> = {};
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const key of [
    "x",
    "y",
    "x1",
    "x2",
    "y1",
    "y2",
    "node",
    "ms",
    "durationMs",
    "clear_task",
    "distance",
    "count",
    "steps",
    "limit",
  ]) {
    if (typeof obj[key] === "number" || typeof obj[key] === "boolean") out[key] = obj[key];
  }
  for (const key of [
    "dir",
    "direction",
    "package",
    "key",
    "skill",
    "skillId",
    "skill_id",
    "script",
    "tool",
    "app",
    "platform",
    "action",
  ]) {
    const v = safeName(obj[key]);
    if (v) out[key] = v;
  }
  if (typeof obj.script === "string" && /^[\w.-]+(?:\/[\w.-]+){1,5}$/.test(obj.script) && obj.script.length <= 160)
    out.script = obj.script;
  if ("text" in obj || "input" in obj || "command" in obj) out.content = "已隐藏";
  if (target && typeof target === "object") {
    const t = target as Record<string, unknown>;
    if (typeof t.resource_id === "string" && /^[\w./:-]{1,160}$/.test(t.resource_id)) out.resource_id = t.resource_id;
    if (Array.isArray(t.bounds) && t.bounds.length === 4 && t.bounds.every(Number.isFinite)) out.bounds = t.bounds;
    if (typeof t.bounds === "string" && /^[\d[\], -]{1,60}$/.test(t.bounds)) out.bounds = t.bounds;
  }
  return Object.keys(out).length ? out : undefined;
}
function dirs(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.isSymbolicLink())
    .map((e) => join(path, e.name));
}
// Resolve only the exact engine run referenced by a retained deep capture.
function trajectory(trace: string, root: string) {
  if (!/^[\w-]{1,128}$/.test(trace)) return;
  const files: string[] = [];
  for (const scope of dirs(root)) {
    const base = join(scope, "trajectory");
    if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const account of dirs(join(base, "account"))) {
      const runs = join(account, "runs"),
        dir = join(runs, trace);
      if (![runs, dir].every((d) => lstatSync(d, { throwIfNoEntry: false })?.isDirectory())) continue;
      const path = join(dir, "events.jsonl");
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info?.isFile() && info.size <= 12 * 1024 ** 2) files.push(path);
    }
  }
  if (files.length !== 1) return;
  const byId = new Map<string, Partial<PhoneStep>>();
  for (const line of readFileSync(files[0], "utf8").split("\n")) {
    if (!line.includes("ActionRequested") && !line.includes("ActionExecuted") && !line.includes("GuardDecided"))
      continue;
    const e = JSON.parse(line);
    if (e.run_id !== trace) continue;
    const v = e.payload;
    if (e.type === "ActionRequested")
      byId.set(e.event_id, { name: v.primitive, params: params(v.args, v.target), source: safeName(v.channel) });
    const step = byId.get(e.causation_id);
    if (!step) continue;
    if (e.type === "GuardDecided") {
      step.guard = v.verdict;
      if (v.verdict !== "allow") step.reason = safeName(v.reason);
    }
    if (e.type === "ActionExecuted") {
      step.status = v.ok ? "成功" : "失败";
      step.changed = typeof v.screen_changed === "boolean" ? v.screen_changed : undefined;
      step.ms = Number.isFinite(v.duration_ms) ? v.duration_ms : undefined;
      if (!v.ok) step.reason = safeName(v.gate_id) || redacted(v.error);
    }
  }
  return [...byId.values()];
}

export function engineCommands(run: LensRun, root = join(dirname(location()), "phone-engine")) {
  const steps: PhoneStep[] = [];
  let pending: PhoneStep | undefined;
  let last = 0;
  for (const e of run.events) {
    if (e.name === "ActionRequested") {
      while (last < run.calls.length && run.calls[last].at <= e.at) last++;
      pending = {
        kind: "引擎动作",
        name: e.status,
        at: e.at,
        status: "未见执行回执",
        run: run.id,
        call: last || undefined,
      };
      steps.push(pending);
    } else if (pending && e.name === "GuardDecided") {
      pending.guard = e.status;
      if (e.status === "block") pending.status = "已拦截";
      if (e.status === "draft") pending.status = "待确认";
    } else if (pending && e.name === "ActionExecuted") {
      pending.status = e.status;
      pending = undefined;
    }
  }
  if (run.mode === "deep" && run.trace && steps.length) {
    try {
      const extra = trajectory(run.trace, root);
      // A resumed run can have several Lens files. Never zip a partial or reordered trace.
      if (
        extra &&
        extra.length === steps.length &&
        extra.every(
          (x, i) =>
            x.name === steps[i].name &&
            (!x.guard || x.guard === steps[i].guard) &&
            (!x.status || x.status === steps[i].status),
        )
      ) {
        steps.forEach((s, i) => Object.assign(s, extra[i]));
      }
    } catch {
      /* A missing or partially written trajectory cannot invalidate the Lens receipt. */
    }
  }
  return steps;
}

export function commands(runs: LensRun[]) {
  const steps: PhoneStep[] = [];
  for (const r of runs) {
    steps.push(...engineCommands(r));
    r.calls.forEach((c, index) => {
      const proposal = suggested(r, c);
      if (proposal)
        steps.push({
          kind: "模型建议",
          name: proposal.kind,
          at: c.at,
          run: r.id,
          call: index + 1,
          exact: true,
          status: "仅模型建议",
          params: params(proposal),
        });
      for (const d of c.decisions) {
        if (!tool.test(d.name)) continue;
        steps.push({
          kind: "工具提议",
          at: c.at,
          name: d.name,
          status: d.status || "未见工具回执",
          params: r.mode === "deep" ? params(d.args) : undefined,
          run: r.id,
          call: index + 1,
          exact: true,
        });
      }
    });
  }
  return steps.sort((a, b) => a.at - b.at);
}

type Row = { id: string; title: string; at: number; total: number; failed: number; phoneNames: string[] };
type StepRow = { seq: number; at: number; action: string; method: string; result: string; ms: number; reason: string };
export function historySteps(id?: string, path = location()): { tasks: Row[]; steps: PhoneStep[] } {
  if (!existsSync(path)) return { tasks: [], steps: [] };
  const db = new Database(path, { readonly: true, create: false });
  try {
    if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('run','run_step')").all().length !== 2)
      return { tasks: [], steps: [] };
    const tasks = db
      .query<Omit<Row, "phoneNames"> & { kinds: string | null }, []>(
        `SELECT r.id,r.skill_id title,max(s.at) at,count(*) total,sum(s.result='fail') failed,
    group_concat(distinct case when json_valid(s.action) then coalesce(json_extract(s.action,'$.kind'),json_extract(s.action,'$.type')) end) kinds
    FROM run r JOIN run_step s ON r.id=s.run_id GROUP BY r.id ORDER BY at DESC LIMIT 100`,
      )
      .all()
      .map(({ kinds, ...t }) => ({
        ...t,
        title: safeName(t.title) ?? "本机任务",
        phoneNames: (kinds ?? "")
          .split(",")
          .filter((k) => !!safeName(k))
          .slice(0, 80),
      }));
    if (!id) return { tasks, steps: [] };
    if (!tasks.some((t) => t.id === id)) throw Error("未找到这条本机任务，请刷新列表。");
    const rows = db
      .query<
        StepRow,
        [string]
      >("SELECT seq,at,action,method,result,ms,reason FROM run_step WHERE run_id=? ORDER BY seq LIMIT 1000")
      .all(id);
    return {
      tasks,
      steps: rows.map((r) => {
        let a: Record<string, unknown> = {};
        try {
          const value = JSON.parse(r.action);
          if (value && typeof value === "object") a = value;
        } catch {}
        return {
          seq: r.seq,
          at: r.at,
          kind: "任务步骤",
          name: safeName(a.kind) ?? safeName(a.type) ?? safeName(a.do) ?? "未记录动作",
          status: r.result,
          ms: r.ms,
          source: safeName(r.method),
          params: params(a, a.target),
          reason: r.result === "fail" ? redacted(r.reason) : undefined,
        };
      }),
    };
  } finally {
    db.close();
  }
}
