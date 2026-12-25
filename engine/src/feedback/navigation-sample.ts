import type { AnyTrajectoryEvent, Payloads } from "../trajectory/events.ts";
import { ANCHORS, type PageFeatures } from "../shared/page-features.ts";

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

export function validNavigation(sample: unknown): sample is NavigationSample {
  if (!fields(sample, "from label language operation to version")) return false;
  return sample.operation === "open_search" && (sample.label === "text" || sample.label === "desc") &&
    typeof sample.version === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(sample.version) &&
    (sample.language === "zh" || sample.language === "en") && validPage(sample.from) && validPage(sample.to) &&
    sample.from.layout === sample.to.layout && sample.from.skeleton !== sample.to.skeleton &&
    sample.from.anchors.includes("搜索") && !sample.from.input && sample.to.input;
}

function page(observation: Payloads["ObservationTaken"]): NavigationPage | undefined {
  const f = observation.features;
  if (!f || !observation.fingerprint || !observation.screen_visible) return;
  return { skeleton: "page-" + observation.fingerprint, anchors: f.anchors, containers: f.containers,
    layout: f.layout, input: f.input, dynamic: f.dynamic };
}

/** 仅提取用户任务中已独立核验的首个搜索入口，绝不带后面的查询、输入和页面正文。 */
export function navigationSample(events: readonly AnyTrajectoryEvent[]): NavigationSample | undefined {
  const start = events.find(e => e.type === "RunStarted")?.payload;
  const end = events.find(e => e.type === "RunFinished")?.payload;
  if (start?.trigger !== "user" || start.origin !== "chat" || !start.target_app || !start.app_environment ||
    end?.outcome !== "success" || end.verification !== "passed" || start.demonstration_run_id || start.playbook_id) return;
  if (events.some(e => e.type === "AssistanceRequested" || e.type === "TakeoverStarted" || e.type === "LeakDetected" ||
    e.type === "RunInterrupted" || e.type === "Escalated" || (e.type === "ActionRequested" && (e.payload.replay || e.payload.via_skill)))) return;
  const request = events.find(e => e.type === "ActionRequested");
  if (!request || request.payload.primitive !== "act.tap" || Object.keys(request.payload.args).length) return;
  const target = request.payload.target;
  if (!target || target.nearest || (target.text !== "搜索" && target.content_desc !== "搜索")) return;
  if ([target.text, target.content_desc, target.label].some(v => v && v !== "搜索")) return;
  const i = events.indexOf(request);
  const source = events.slice(0, i).reverse().find(e => e.type === "ObservationTaken");
  const guard = events[i + 1], receipt = events[i + 2], destination = events[i + 3];
  if (source?.payload.package !== start.target_app || destination?.type !== "ObservationTaken" ||
    destination.payload.package !== start.target_app || guard?.type !== "GuardDecided" || guard.causation_id !== request.event_id ||
    guard.payload.verdict !== "allow" || guard.payload.risk_tier !== "R0" || guard.payload.uncertain ||
    receipt?.type !== "ActionExecuted" || receipt.causation_id !== request.event_id || !receipt.payload.ok ||
    !receipt.payload.screen_changed || receipt.payload.outcome_unknown) return;
  const sample = { operation: "open_search", version: start.app_environment.version,
    language: start.app_environment.locale.split(/[-_]/)[0], label: target.text ? "text" : "desc",
    from: page(source.payload), to: page(destination.payload) };
  return validNavigation(sample) ? sample : undefined;
}
