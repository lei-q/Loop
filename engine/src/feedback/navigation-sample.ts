import type { AnyTrajectoryEvent, Payloads } from "../trajectory/events.ts";
import { ANCHORS, type PageFeatures } from "../shared/page-features.ts";
import { canSamplePages } from "./traffic.ts";

/** 公共导航片段 v1。页面身份来自去文字的稳定骨架，附加条件使用有限词表。 */
export interface NavigationPage extends PageFeatures {
  skeleton: string;
}

export interface NavigationSample {
  operation: "open_search";
  version: string;
  language: "zh" | "en";
  from: NavigationPage;
  to: NavigationPage;
  label: "text" | "desc";
}

export interface NavigationFailure extends Omit<NavigationSample, "to"> {
  reason: "unchanged" | "missing_input";
  observed: NavigationPage;
  recovery?: NavigationSample;
}

function fields(value: unknown, keys: string): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.keys(value).sort().join(" ") === keys;
}

function validPage(p: unknown): p is NavigationPage {
  return fields(p, "anchors containers dynamic input layout skeleton") &&
    typeof p.skeleton === "string" && /^page-[a-f0-9]{16}$/.test(p.skeleton) &&
    (p.layout === "portrait" || p.layout === "landscape" || p.layout === "square") &&
    typeof p.input === "boolean" && typeof p.dynamic === "boolean" &&
    Array.isArray(p.anchors) && p.anchors.length <= ANCHORS.length && p.anchors.every(a => ANCHORS.includes(a)) &&
    new Set(p.anchors).size === p.anchors.length && Array.isArray(p.containers) && p.containers.length <= 5 &&
    p.containers.every(c => ["left", "right", "top", "bottom", "main"].includes(c)) && new Set(p.containers).size === p.containers.length;
}

function validSource(sample: Record<string, unknown>): sample is Record<string, unknown> & Omit<NavigationSample, "to"> {
  return sample.operation === "open_search" && (sample.label === "text" || sample.label === "desc") &&
    typeof sample.version === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(sample.version) &&
    (sample.language === "zh" || sample.language === "en") && validPage(sample.from) &&
    sample.from.anchors.includes("搜索") && !sample.from.input;
}

export function validNavigation(sample: unknown): sample is NavigationSample {
  return fields(sample, "from label language operation to version") && validSource(sample) && validPage(sample.to) &&
    sample.from.layout === sample.to.layout && sample.from.skeleton !== sample.to.skeleton && sample.to.input;
}

export function validFailure(sample: unknown): sample is NavigationFailure {
  if (!fields(sample, "from label language observed operation reason version") &&
      !fields(sample, "from label language observed operation reason recovery version")) return false;
  if (!validSource(sample) || !validPage(sample.observed) || sample.observed.input ||
      sample.from.layout !== sample.observed.layout || sample.reason !==
      (sample.from.skeleton === sample.observed.skeleton ? "unchanged" : "missing_input")) return false;
  const next = sample.recovery;
  return next === undefined || (validNavigation(next) && next.version === sample.version && next.language === sample.language &&
    next.from.skeleton === sample.observed.skeleton && next.from.layout === sample.from.layout &&
    (next.label !== sample.label || next.from.skeleton !== sample.from.skeleton));
}

function page(observation: Payloads["ObservationTaken"]): NavigationPage | undefined {
  const f = observation.features;
  if (!f || !observation.fingerprint || !observation.screen_visible) return;
  return { skeleton: "page-" + observation.fingerprint, anchors: f.anchors, containers: f.containers,
    layout: f.layout, input: f.input, dynamic: f.dynamic };
}

function observedTap(events: readonly AnyTrajectoryEvent[], i: number, app: string) {
  const request = events[i];
  if (request?.type !== "ActionRequested" || request.payload.primitive !== "act.tap" || Object.keys(request.payload.args).length) return;
  const target = request.payload.target;
  if (!target || target.nearest || (target.text !== "搜索" && target.content_desc !== "搜索")) return;
  if ([target.text, target.content_desc, target.label].some(v => v && v !== "搜索")) return;
  const source = events.slice(0, i).reverse().find(e => e.type === "ObservationTaken");
  const guard = events[i + 1], receipt = events[i + 2], destination = events[i + 3];
  if (source?.payload.package !== app || destination?.type !== "ObservationTaken" ||
    destination.payload.package !== app || guard?.type !== "GuardDecided" || guard.causation_id !== request.event_id ||
    guard.payload.verdict !== "allow" || guard.payload.risk_tier !== "R0" || guard.payload.uncertain ||
    receipt?.type !== "ActionExecuted" || receipt.causation_id !== request.event_id || !receipt.payload.ok ||
    receipt.payload.gate_id || receipt.payload.outcome_unknown) return;
  const from = page(source.payload), to = page(destination.payload);
  if (!from || !to) return;
  return { from, to, changed: receipt.payload.screen_changed, label: target.text ? "text" : "desc" };
}

/** 入口成败与任务结局分别记录。环境、接管、公共回放或后续任务失败都不能充当入口反例。 */
export function navigationEvidence(events: readonly AnyTrajectoryEvent[]): { navigation?: NavigationSample; navigationFailure?: NavigationFailure } {
  const start = events.find(e => e.type === "RunStarted")?.payload;
  const end = events.find(e => e.type === "RunFinished")?.payload;
  if (start?.trigger !== "user" || start.origin !== "chat" || !start.target_app || !start.app_environment ||
      !end || end.prelim_failure_tag === "environment" || start.demonstration_run_id || start.playbook_id || !canSamplePages(events)) return {};
  const verified = end.outcome === "success" && end.verification === "passed";
  if (!verified && end.outcome !== "fail") return {};
  if (events.some(e => e.type === "AssistanceRequested" || e.type === "TakeoverStarted" || e.type === "LeakDetected" ||
    e.type === "RunInterrupted" || (e.type === "Escalated" && (e.payload.replay || e.payload.step === "assist")) ||
    (e.type === "ActionRequested" && (e.payload.replay || e.payload.via_skill)))) return {};
  const first = events.findIndex(e => e.type === "ActionRequested");
  const tap = observedTap(events, first, start.target_app);
  if (!tap) return {};
  const env = { operation: "open_search", version: start.app_environment.version, language: start.app_environment.locale.split(/[-_]/)[0] };
  const source = { ...env, label: tap.label, from: tap.from };
  const entry = { ...source, to: tap.to };
  if (tap.to.input) return verified && tap.changed && !events.some(e => e.type === "Escalated") && validNavigation(entry)
    ? { navigation: entry } : {};
  const second = events.findIndex((e, index) => index > first && e.type === "ActionRequested");
  // 页面晚到但没有再次操作，不把过渡帧记成失败。
  if (events.slice(first + 4, second < 0 ? undefined : second).some(e => e.type === "ObservationTaken" && e.payload.features?.input)) return {};
  const recovery = verified && second >= 0 ? observedTap(events, second, start.target_app) : undefined;
  const failure = { ...source, reason: tap.from.skeleton === tap.to.skeleton ? "unchanged" : "missing_input", observed: tap.to,
    ...(recovery?.changed ? { recovery: { ...env, label: recovery.label, from: recovery.from, to: recovery.to } } : {}) };
  if (verified && !failure.recovery) return {};
  return validFailure(failure) ? { navigationFailure: failure } : {};
}

export function navigationSample(events: readonly AnyTrajectoryEvent[]): NavigationSample | undefined {
  return navigationEvidence(events).navigation;
}
