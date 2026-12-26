import { countKey, MAX_NAVIGATION_COUNTS, navigationKey, navigationSince } from "./navigation-counts.ts";
import { trafficCounts } from "./traffic.ts";
import { validFailure, validNavigation } from "./navigation-sample.ts";
import { createHash } from "node:crypto";
import { knowledgeBaseline } from "../knowledge/app-profile.ts";

export function appHashOf(app: string): string {
  return `app-${createHash("sha256").update(`app:${app}`).digest("hex").slice(0, 16)}`;
}

const wechatHash = appHashOf("com.tencent.mm");
export const WECHAT_BASELINE = knowledgeBaseline("com.tencent.mm");

/** 旧微信样本已去除上下文，无法补做会话核对。 */
export function legacyWechatSample(appHash: unknown, version: unknown): boolean {
  return appHash === wechatHash && version !== WECHAT_BASELINE;
}

/** 联调域只允许固定的导航词与统计事实。用户文字、任意控件、观察内容不能成为云端技能。 */
const hash = /^app-[a-f0-9]{16}$/;
const opaque = /^ref-[a-f0-9]{24}$/;
const tags = new Set([
  "task_gap",
  "app_gap",
  "page_gap",
  "perception",
  "execution_fault",
  "judge_error",
  "environment",
  "guard_leak",
  "capability_gap",
  "other",
]);
const primitives = new Set([
  "act.tap",
  "act.back",
  "act.home",
  "act.wait",
  "act.swipe",
  "act.input",
  "act.key",
  "act.launch",
  "act.clear_input",
  "act.deeplink",
  "act.force_stop",
]);
const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const iso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1e9;
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function exact(v: unknown, keys: string): v is Record<string, unknown> {
  return (
    record(v) && Object.keys(v).sort().join(" ") === keys.split(" ").sort().join(" ") && keys.split(" ").every((k) => Object.hasOwn(v, k))
  );
}
const counts = (v: unknown, keys: string) => exact(v, keys) && Object.values(v).every(count);
const match = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);
const refs = (v: unknown) => Array.isArray(v) && v.length <= 20 && v.every((id) => match(id, opaque));
const op = (v: unknown) => v === null || (typeof v === "string" && primitives.has(v));
const tag = (v: unknown) => typeof v === "string" && tags.has(v);
export const NAV_LABELS = new Set(["设置", "通用设置", "首页", "菜单", "返回", "搜索"]);

function validEvent(e: unknown): boolean {
  if (!exact(e, "type scope payload") || !exact(e.scope, "kind") || e.scope.kind !== "user") return false;
  const p = e.payload;
  switch (e.type) {
    case "RunStarted":
      return exact(p, "task_text") && p.task_text === "{{参数}}";
    case "ObservationTaken":
      return exact(p, "package") && match(p.package, hash);
    case "ModelCalled":
      return exact(p, "input_summary output") && p.input_summary === "" && p.output === "";
    case "ActionRequested":
      return (
        exact(p, "primitive target args") &&
        typeof p.primitive === "string" &&
        primitives.has(p.primitive) &&
        (p.target === null || (exact(p.target, "text") && typeof p.target.text === "string" && NAV_LABELS.has(p.target.text))) &&
        record(p.args) &&
        Object.entries(p.args).every(
          ([k, v]) => (k === "text" && v === "{{参数}}") || (["x", "y"].includes(k) && count(v) && Number(v) < 16384),
        )
      );
    case "ActionExecuted":
      return exact(p, "ok screen_changed") && typeof p.ok === "boolean" && typeof p.screen_changed === "boolean";
    case "RunFinished":
      return exact(p, "outcome") && (p.outcome === "fail" || p.outcome === "success");
    default:
      return false;
  }
}

/** 反例必须与已投影的同应用点击、回执和任务结果一致，恢复动作另行核对。 */
function validFailureEvents(c: Record<string, unknown>): boolean {
  if (c.navigationFailure === undefined) return true;
  if (c.navigation !== undefined || !validFailure(c.navigationFailure) || c.failureTag === "environment" ||
      !!c.navigationFailure.recovery !== (c.outcome === "success")) return false;
  const events = c.events as { type: string; payload: Record<string, unknown> }[];
  if (events[0]?.type !== "RunStarted") return false;
  const apps = new Set(events.filter(e => e.type === "ObservationTaken").map(e => e.payload.package));
  if (apps.size !== 1) return false;
  const steps = events.flatMap((e, i) => e.type === "ActionRequested" ? [i] : []);
  for (let n = 0; n < (c.navigationFailure.recovery ? 2 : 1); n++) {
    const index = steps[n];
    if (index === undefined || !events.slice(0, index).some(e => e.type === "ObservationTaken")) return false;
    const request = events[index]!.payload, receipt = events[index + 1];
    if (request.primitive !== "act.tap" || (request.target as { text?: string } | null)?.text !== "搜索" ||
        Object.keys(request.args as object).length || receipt?.type !== "ActionExecuted" || !receipt.payload.ok ||
        (n === 1 && !receipt.payload.screen_changed) || events[index + 2]?.type !== "ObservationTaken") return false;
  }
  return true;
}

/** 客户端入队和服务端验签后各执行一次；禁止自由文本、未哈希 ID 与不完整统计。 */
export function validProjection(pkg: unknown): boolean {
  if (!record(pkg) || !record(pkg.installation) || !record(pkg.consent) || !record(pkg.sampleWindow) || !record(pkg.stats)) return false;
  const s = pkg.stats;
  if (
    !match(pkg.packageId, /^pkg-[a-f0-9]{20}$/) ||
    !match(pkg.installation.clientVersion, version) ||
    !match(pkg.installation.engineVersion, version) ||
    pkg.consent.policyVersion !== "2026-12-16" ||
    !iso(pkg.createdAt) ||
    !iso(pkg.sampleWindow.from) ||
    !iso(pkg.sampleWindow.to) ||
    (pkg.app !== null && (!record(pkg.app) || (pkg.app.version !== null && !match(pkg.app.version, version))))
  )
    return false;
  if (
    s.schema !== 1 ||
    !iso(s.generatedAt) ||
    !exact(s.window, "from to") ||
    (s.window.from !== null && !iso(s.window.from)) ||
    (s.window.to !== null && !iso(s.window.to)) ||
    ![s.runs, s.success, s.failure, s.partial, s.aborted].every(count) ||
    s.runs !== pkg.sampleWindow.runCount ||
    s.runs !== Number(s.success) + Number(s.failure) + Number(s.partial) + Number(s.aborted) ||
    !counts(s.assistance, "security knowledge clarify") ||
    !counts(s.actions, "total failed guardBlocks changed") ||
    !exact(s.model, "calls timeouts cost") ||
    !count(s.model.calls) ||
    !count(s.model.timeouts) ||
    !number(s.model.cost) ||
    !record(s.byFailureTag) ||
    !Object.entries(s.byFailureTag).every(([k, v]) => tags.has(k) && count(v)) ||
    !record(s.byApp) ||
    !Object.entries(s.byApp).every(([k, v]) => hash.test(k) && counts(v, "runs success failure"))
  )
    return false;
  for (const xs of [s.successExperiences, pkg.successExperiences]) {
    if (
      !Array.isArray(xs) ||
      !xs.every(
        (x) =>
          record(x) &&
          match(x.app, hash) &&
          (x.playbookId === null || match(x.playbookId, opaque)) &&
          x.key === `${x.app}|${x.playbookId ?? "none"}` &&
          count(x.runs) &&
          number(x.successRate) &&
          Number(x.successRate) <= 1 &&
          number(x.modelCallsAvg) &&
          number(x.actionCountAvg) &&
          refs(x.evidenceRunIds),
      )
    )
      return false;
  }
  if (
    !Array.isArray(pkg.failureClusters) ||
    !pkg.failureClusters.every(
      (c) =>
        record(c) &&
        tag(c.primary) &&
        (c.secondary === null || tag(c.secondary)) &&
        op(c.rootOperation) &&
        (c.app === null || match(c.app, hash)) &&
        Array.isArray(c.apps) &&
        c.apps.every((a) => match(a, hash)) &&
        c.key === `${c.primary}|${c.app ?? "?"}` &&
        count(c.count) &&
        Number(c.count) <= Number(s.failure) &&
        count(c.excluded) &&
        refs(c.runIds) &&
        iso(c.firstAt) &&
        iso(c.lastAt),
    )
  )
    return false;
  if (s.traffic !== undefined) {
    const t = s.traffic;
    if (!record(t) || !counts(t, Object.keys(trafficCounts()).join(" ")) ||
        Object.values(t).reduce<number>((n, value) => n + Number(value), 0) !== s.runs ||
        (Array.isArray(pkg.cases) && pkg.cases.length > Number(t.direct) + Number(t.scheduled)) ||
        (Array.isArray(s.successExperiences) && s.successExperiences.length) ||
        (Array.isArray(pkg.successExperiences) && pkg.successExperiences.length)) return false;
  }
  const firstDay = pkg.sampleWindow.from.slice(0, 10);
  const lastDay = pkg.sampleWindow.to.slice(0, 10);
  const createdDay = pkg.createdAt.slice(0, 10);
  function validDay(day: unknown) {
    return day === undefined || (typeof day === "string" && day.length === 10 && iso(day + "T00:00:00.000Z") &&
      day >= firstDay && day <= lastDay && day <= createdDay);
  }
  const validCases = (
    pkg.cases === undefined ||
    (Array.isArray(pkg.cases) &&
      pkg.cases.every(
        (c) =>
          record(c) &&
          validDay(c.observedDay) &&
          match(c.runId, opaque) &&
          (c.navigation === undefined || (c.outcome === "success" && validNavigation(c.navigation))) &&
          exact(c.expected, "outcome") &&
          op(c.rootOperation) &&
          (c.failureTag === null || tag(c.failureTag)) &&
          (c.playbookFingerprint === null || match(c.playbookFingerprint, opaque)) &&
          (c.knowledgeVersion === null || match(c.knowledgeVersion, /^kv-\d{1,8}$/)) &&
          Array.isArray(c.events) &&
          c.events.every(validEvent) &&
          !c.events.some(e => e.type === "ObservationTaken" && legacyWechatSample(e.payload.package, c.knowledgeVersion)) &&
          validFailureEvents(c) &&
          c.events.at(-1)?.type === "RunFinished" &&
          c.events.at(-1)?.payload.outcome === c.outcome,
      ))
  );
  if (!validCases || s.navigationCounts === undefined) return validCases;
  if (
    pkg.consent.mode !== "samples" ||
    pkg.scope !== "app" ||
    !record(pkg.app) ||
    !pkg.app.version ||
    !record(s.traffic) ||
    !Array.isArray(s.navigationCounts) ||
    !s.navigationCounts.length ||
    s.navigationCounts.length > MAX_NAVIGATION_COUNTS ||
    Object.keys(s.byApp).length !== 1 ||
    Object.keys(s.byApp)[0] !== pkg.app.packageHash
  )
    return false;

  const since = navigationSince(Date.parse(pkg.createdAt));
  const remaining = new Map<string, number>();
  const digest = /^nav-[a-f0-9]{24}$/;
  let total = 0,
    successes = 0;
  for (const row of s.navigationCounts) {
    if (
      !exact(row, "day source result count") ||
      typeof row.day !== "string" ||
      !validDay(row.day) ||
      row.day < since ||
      typeof row.source !== "string" ||
      !digest.test(row.source) ||
      typeof row.result !== "string" ||
      typeof row.count !== "number" ||
      !count(row.count) ||
      !row.count
    )
      return false;
    if (digest.test(row.result)) successes += row.count;
    else if (row.result !== "unchanged" && row.result !== "missing_input") return false;
    const key = countKey({ day: row.day, source: row.source, result: row.result });
    if (remaining.has(key)) return false;
    remaining.set(key, row.count);
    total += row.count;
  }
  if (
    total > Number(s.traffic.direct) ||
    total > Number(s.success) + Number(s.failure) ||
    successes > Number(s.success)
  )
    return false;
  // 每个抽中的近期案例都应出现在当天的入口计数里，恢复成功仍是首个入口的反例。
  let recovered = 0,
    failed = 0;
  for (const c of Array.isArray(pkg.cases) ? pkg.cases : []) {
    const entry = c.navigation ?? c.navigationFailure;
    if (!entry) continue;
    if (!c.observedDay || entry.version !== pkg.app.version || c.playbookFingerprint) return false;
    if (c.observedDay < since) continue;
    if (c.navigationFailure?.recovery) recovered++;
    if (c.outcome === "fail") failed++;
    const key = countKey({ day: c.observedDay, ...navigationKey(entry, c.knowledgeVersion) });
    const available = remaining.get(key);
    if (!available) return false;
    remaining.set(key, available - 1);
  }
  return successes + recovered <= Number(s.success) && failed <= Number(s.failure);
}

/** 仅排除固定格式的摘要和签名，避免随机十六进制片段被当成手机号；其余字段仍须过白名单。 */
export function privacyText(value: unknown): string {
  return JSON.stringify(value, (key, v) => {
    if (typeof v !== "string") return v;
    if ((key === "source" || key === "result") && /^nav-[a-f0-9]{24}$/.test(v)) return "";
    if (key === "digest" && /^[0-9a-f]{64}$/.test(v)) return "";
    if (key === "value" && /^[A-Za-z0-9+/]{86}==$/.test(v)) return "";
    return v.replace(/\b(?:anon|smp|app|ref|pkg|inst|page)-[a-f0-9]{16,64}\b/g, "[摘要]");
  });
}
