import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { listRuns, listScopes, readRun } from "../trajectory/writer.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { appHashOf, canonicalJson } from "./cloud-contract.ts";
import { deploymentIdentity, signCloudRequest } from "./cloud-request.ts";

const operations = [
  "tap",
  "long_press",
  "input",
  "clear_input",
  "back",
  "home",
  "launch",
  "swipe",
  "key",
  "wait",
  "deeplink",
  "other",
];
const failureCodes = [
  "element_stale",
  "page_changed",
  "text_focus_lost",
  "input_unconfirmed",
  "tree_timeout",
  "device_offline",
  "takeover",
  "input_unavailable",
  "device_unauthorized",
  "app_crashed",
  "route_mismatch",
];
const results = ["ok", "blocked", "draft", "unknown", "failed", ...failureCodes];
const outcomes = ["success", "fail", "aborted", "partial"];
const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const id = /^diag-[0-9a-f]{24}$/;
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const fields = (v: unknown, names: string) => !!v && typeof v === "object" && Object.keys(v).sort().join(" ") === names;

export interface DiagnosticReport {
  schema: 1;
  id: string;
  appHash: string;
  appVersion: string | null;
  loopVersion: string | null;
  outcome: string;
  steps: Array<{ operation: string; result: string; changed: boolean; ms: number; source: string }>;
}
export const DIAGNOSTIC_TTL = 7 * 86_400_000;
export interface Submission {
  installationId: string;
  report: DiagnosticReport;
  approval: { digest: string; previewedAt: number; confirmedAt: number; training: boolean };
}

export function validReport(value: unknown): value is DiagnosticReport {
  const r = value as DiagnosticReport;
  return (
    fields(r, "appHash appVersion id loopVersion outcome schema steps") &&
    r.schema === 1 &&
    typeof r.id === "string" &&
    id.test(r.id) &&
    typeof r.appHash === "string" &&
    /^app-[0-9a-f]{16}$/.test(r.appHash) &&
    [r.appVersion, r.loopVersion].every((v) => v === null || (typeof v === "string" && version.test(v))) &&
    outcomes.includes(r.outcome) &&
    Array.isArray(r.steps) &&
    r.steps.length <= 128 &&
    r.steps.every(
      (s) =>
        fields(s, "changed ms operation result source") &&
        operations.includes(s.operation) &&
        results.includes(s.result) &&
        ["local", "builtin", "planner"].includes(s.source) &&
        typeof s.changed === "boolean" &&
        Number.isSafeInteger(s.ms) &&
        s.ms >= 0 &&
        s.ms <= 86400000,
    )
  );
}

export function validSubmission(value: unknown, now: number): value is Submission {
  const record = value as Submission;
  if (
    !fields(record, "approval installationId report") ||
    !validReport(record.report) ||
    !fields(record.approval, "confirmedAt digest previewedAt training")
  )
    return false;
  const a = record.approval;
  return (
    a.digest === digest(record.report) &&
    typeof record.installationId === "string" &&
    /^anon-[0-9a-f]{24}$/.test(record.installationId) &&
    typeof a.training === "boolean" &&
    Number.isSafeInteger(a.previewedAt) &&
    Number.isSafeInteger(a.confirmedAt) &&
    a.previewedAt > 0 &&
    a.confirmedAt - a.previewedAt <= 900000 &&
    a.confirmedAt >= a.previewedAt &&
    a.previewedAt <= now + 300000 &&
    a.confirmedAt <= now + 300000 &&
    now - a.previewedAt <= 900000
  );
}

/** 重新投影动作与回执。自由文本、设备信息、账号、页面原文和模型请求都没有对应的出站字段。 */
function project(events: AnyTrajectoryEvent[], app: string, key: string): DiagnosticReport | null {
  const start = events.find((e) => e.type === "RunStarted")?.payload;
  const end = events.find((e) => e.type === "RunFinished")?.payload;
  if (
    !start ||
    start.target_app !== app ||
    start.trigger !== "user" ||
    start.origin !== "chat" ||
    start.read_only ||
    !end
  )
    return null;
  const steps: DiagnosticReport["steps"] = [];
  const actions = new Map<string, DiagnosticReport["steps"][number]>();
  for (const e of events) {
    if (e.type === "ActionRequested") {
      const p = e.payload;
      if (typeof p.primitive !== "string" || !p.args) return null;
      const op =
        p.primitive === "act.tap" && p.args.longPress === true ? "long_press" : p.primitive.replace(/^act\./, "");
      const step = {
        operation: operations.includes(op) ? op : "other",
        result: "unknown",
        changed: false,
        ms: 0,
        source: p.replay?.bundle_id ? "builtin" : p.replay || p.via_skill ? "local" : "planner",
      };
      steps.push(step);
      actions.set(e.event_id, step);
    }
    const step = e.causation_id && actions.get(e.causation_id);
    if (!step) continue;
    if (e.type === "GuardDecided" && e.payload.verdict !== "allow")
      step.result = e.payload.verdict === "draft" ? "draft" : "blocked";
    if (e.type === "ActionExecuted") {
      const p = e.payload;
      const code = p.error_code;
      if (step.result !== "blocked")
        step.result = p.ok
          ? "ok"
          : code && failureCodes.includes(code)
            ? code
            : p.outcome_unknown
              ? "unknown"
              : "failed";
      step.changed = p.screen_changed;
      step.ms = Math.round(p.duration_ms);
    }
  }
  const report: DiagnosticReport = {
    schema: 1,
    id: "diag-" + key.slice(0, 24),
    appHash: appHashOf(app),
    appVersion:
      start.app_environment && version.test(start.app_environment.version) ? start.app_environment.version : null,
    loopVersion: start.loop_version && version.test(start.loop_version) ? start.loop_version : null,
    outcome: end.outcome,
    steps,
  };
  return validReport(report) ? report : null;
}

export type DiagnosticOp = {
  op: "list" | "preview" | "submit" | "history" | "withdraw";
  app: string;
  origin: string;
  key?: string;
  previewedAt?: number;
  digest?: string;
  training?: boolean;
  id?: string;
};

export function diagnostic(dataDir: string, query: DiagnosticOp, now = Date.now()) {
  const { op, app, origin } = query;
  if (op === "history" || op === "withdraw") {
    if (op === "withdraw" && !id.test(query.id ?? "")) throw Error("诊断编号无效");
    const who = deploymentIdentity(dataDir, origin);
    const request = signCloudRequest(who, "/v1/evolution/diagnostics/" + op, {
      installationId: who.anonymousId,
      ...(op === "withdraw" ? { id: query.id } : {}),
    });
    return { request, registration: register(who) };
  }
  const root = join(dataDir, "trajectory");
  const recent = [];
  for (const scope of listScopes(root))
    for (const run of listRuns(root, scope)) {
      const key = digest([origin, dataDir, scope, run]);
      if (op !== "list" && query.key !== key) continue;
      const dir = scope.kind === "account" ? join("account", scope.account_id) : "user";
      const file = resolve(root, dir, "runs", run, "events.jsonl");
      if (
        realpathSync(file) !== join(realpathSync(dataDir), "trajectory", dir, "runs", run, "events.jsonl") ||
        statSync(file).size > 16 * 1024 * 1024
      )
        continue;
      const { events, corruptLines } = readRun(root, scope, run);
      if (corruptLines || events.some((e) => !e || e.run_id !== run || !e.payload)) continue;
      const report = project(events, app, key);
      const at = Date.parse(events.find((e) => e.type === "RunFinished")?.ts ?? "");
      if (!report || !Number.isFinite(at)) continue;
      if (op === "list") {
        recent.push({ key, at, outcome: report.outcome, steps: report.steps.length });
        continue;
      }
      if (op === "preview") return { preview: { report, digest: digest(report), previewedAt: now } };
      if (op !== "submit" || !query.previewedAt || !query.digest || typeof query.training !== "boolean")
        throw Error("请先预览诊断材料");
      const who = deploymentIdentity(dataDir, origin);
      const submission = {
        installationId: who.anonymousId,
        report,
        approval: { previewedAt: query.previewedAt, confirmedAt: now, digest: query.digest, training: query.training },
      };
      if (!validSubmission(submission, now)) throw Error("诊断内容已变化或预览过期，请重新预览");
      return {
        request: signCloudRequest(who, "/v1/evolution/diagnostics/submit", submission),
        registration: register(who),
      };
    }
  if (op === "list") return { recent: recent.sort((a, b) => b.at - a.at).slice(0, 30) };
  throw Error("该任务已不可用，请重新选择");
}

function register(who: ReturnType<typeof deploymentIdentity>) {
  return signCloudRequest(who, "/v1/evolution/installations", {
    installationId: who.anonymousId,
    publicKey: who.publicKeyPem,
  });
}
