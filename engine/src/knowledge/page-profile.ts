import { createHash } from "node:crypto";
import type { AppEnvironment, Layout, PageFeatures, Region } from "../shared/page-features.ts";
import { Confidence, type Outcome } from "../shared/confidence.ts";
import type { AnyTrajectoryEvent, Payloads } from "../trajectory/events.ts";
import type { PageGraph, PageNode } from "./page-graph.ts";

export interface ProfileObservation {
  fingerprint: string;
  environment: AppEnvironment;
  features: PageFeatures;
}

export interface PageProfile {
  id: string;
  version: string;
  environment: AppEnvironment;
  features: PageFeatures;
  evidence: Array<Outcome & { source: "exploration" | "demonstration" | "builtin"; rollbackId?: string }>;
}

/** 同一运行内同一页面只贡献一次，动态标记仅依据稳定结构上可见内容的被动变化。 */
export function observedProfiles(events: readonly AnyTrajectoryEvent[], app: string): ProfileObservation[] {
  const start = events.find(e => e.type === "RunStarted")?.payload;
  if (!start || start.target_app !== app || !start.app_environment || start.trigger === "revalidation" || start.origin === "shadow") return [];
  const accepted = new Set(events.flatMap(e => e.type === "SubgoalAccepted" ? [e.subgoal_id] : []));
  const seen = new Map<string, ProfileObservation>();
  let previous: Payloads["ObservationTaken"] | undefined;
  for (const e of events) {
    if (e.type === "ActionRequested") previous = undefined;
    if (e.type !== "ObservationTaken") continue;
    const { features, fingerprint, tree } = e.payload;
    if (e.payload.package !== app || !features || !fingerprint || !tree || !accepted.has(e.subgoal_id)) {
      previous = undefined;
      continue;
    }
    const key = fingerprint + ":" + features.layout;
    const sample = seen.get(key) ?? { fingerprint, environment: start.app_environment, features: structuredClone(features) };
    if (previous?.fingerprint === fingerprint && previous.tree?.sha256 !== tree.sha256 &&
        previous.features?.layout === features.layout && !features.input) sample.features.dynamic = true;
    seen.set(key, sample);
    previous = e.payload;
  }
  return [...seen.values()];
}

export function recordProfile(node: PageNode, sample: ProfileObservation, evidence: PageProfile["evidence"][number]): void {
  const { environment, features } = sample;
  const id = [node.id, environment.version, environment.locale, features.layout].join(":");
  const version = createHash("sha256").update(JSON.stringify(features)).digest("hex").slice(0, 16);
  const profiles = node.profiles ??= [];
  if (profiles.some(p => p.id === id && p.evidence.some(o => o.runId === evidence.runId))) return;
  for (const p of profiles) {
    if (p.id === id) p.evidence.push({ ...evidence, success: p.version === version });
  }
  if (!profiles.some(p => p.id === id && p.version === version)) {
    profiles.push({ id, version, environment: { ...environment }, features: structuredClone(features), evidence: [evidence] });
  }
  node.lastVerifiedVersion = environment.version;
}

export function activeProfile(node: PageNode, env: AppEnvironment, layout: Layout, now: number): PageProfile | undefined {
  if (node.invalid) return;
  return node.profiles?.filter(p => p.environment.version === env.version && p.environment.locale === env.locale &&
    p.features.layout === layout && new Confidence(p.evidence).isTrusted(now))
    .sort((a, b) => new Confidence(b.evidence).score(now) - new Confidence(a.evidence).score(now))[0];
}

const REGION_NAMES: Record<Region, string> = { left: "左栏", right: "右栏", bottom: "底部面板", top: "顶部栏", main: "主区域" };

export function featureHints({ anchors, containers, input, dynamic }: PageFeatures): string[] {
  const hints: string[] = [];
  if (anchors.length) hints.push("本页常见栏目或控件：" + anchors.slice(0, 8).join("、"));
  if (containers.length) hints.push("可滚动区域：" + containers.map(c => REGION_NAMES[c]).join("、"));
  if (input) hints.push("本页通常有输入框，按当前焦点核对");
  if (dynamic) hints.push("页面内容会动态变化，按目标区域核对");
  return hints;
}

export function profileHints(graph: PageGraph, node: PageNode, env: AppEnvironment, layout: Layout, goal: string, now: number): string[] {
  const profile = activeProfile(node, env, layout, now);
  if (!profile) return [];
  const { anchors } = profile.features;
  const hints = featureHints(profile.features);
  for (const edge of graph.outgoing(node.id)) {
    const target = edge.action.target;
    const label = anchors.find(a => (target?.text === a || target?.content_desc === a) && goal.includes(a));
    if (label && edge.lastVerifiedVersion === env.version && graph.edgeState(edge.id, now) === "trusted" && !graph.node(edge.to)?.invalid) {
      hints.push("曾通过「" + label + "」进入下一页，按当前页面确认");
      break;
    }
  }
  return hints;
}
