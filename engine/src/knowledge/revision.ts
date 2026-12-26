import { createHash } from "node:crypto";
import type { EdgeAction, PageEdge, PageGraph, PageNode } from "./page-graph.ts";
import type { Playbook, PlaybookStep } from "./playbook.ts";
import type { Layout, VerifiedEnvironment } from "../shared/page-features.ts";
export type { VerifiedEnvironment } from "../shared/page-features.ts";
import type { Locator } from "../shared/protocol.ts";
import type { Provenance } from "./store.ts";

/** 逻辑键由分区目录、应用、类型和条目 ID 组成。成败、时间与状态变化不改变内容版本。 */
export interface Revision {
  version: string;
  source: Provenance;
  createdAt: number;
  scope: "partition";
  environments: VerifiedEnvironment[];
}

export function verifyEnvironment(revision: Revision | undefined, evidence: VerifiedEnvironment): void {
  if (!revision) return;
  const prev = (revision.environments ??= []).find(
    (e) => e.appVersion === evidence.appVersion && e.locale === evidence.locale && e.layout === evidence.layout,
  );
  if (!prev) revision.environments.push({ ...evidence });
  else if (prev.runId !== evidence.runId && prev.verifiedAt <= evidence.verifiedAt) Object.assign(prev, evidence);
}

export interface EdgeDependency {
  index: number;
  id: string;
  version: string;
}

function version(value: unknown) {
  const canonical = JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    );
  });
  return "v-" + createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function nodeVersion(node: PageNode) {
  return version([node.id, node.activity, node.kind, node.deepLink, node.isHome, [...node.fingerprints].sort()]);
}

export function edgeVersion(edge: Pick<PageEdge, "from" | "to" | "action">) {
  return version([edge.from, edge.to, edge.action]);
}

export function playbookVersion(book: Pick<Playbook, "app" | "template" | "steps">) {
  return version([book.app, book.template, book.steps]);
}

export function revision(version: string, source: Provenance, createdAt: number): Revision {
  return { version, source: { ...source }, createdAt, scope: "partition", environments: [] };
}

/** 旧流程允许只有页面引用。新记录仅绑定当时确实存在的同一步，页内输入不产生跨页依赖。 */
export function edgeDependencies(graph: PageGraph, steps: PlaybookStep[]): EdgeDependency[] {
  return steps.flatMap((step, index) => {
    if (step.from === step.to) return [];
    const expected = edgeVersion(step);
    const edge = graph.outgoing(step.from).find((e) => edgeVersion(e) === expected);
    return edge ? [{ index, id: edge.id, version: expected }] : [];
  });
}

/** 结构化引用使用时再核对，旧数据没有环境证据时仍按旧前置条件执行。 */
export function acceptsEnvironment(
  environments: readonly VerifiedEnvironment[] | undefined,
  env: { version: string; locale: string } | undefined,
  layout: Layout,
) {
  return (
    !environments?.length ||
    (!!env && environments.some((e) => e.appVersion === env.version && e.locale === env.locale && e.layout === layout))
  );
}

export function matchesStep(
  action: EdgeAction,
  actual: { primitive: string; args: Record<string, unknown>; target: (Locator & { locator?: Locator }) | null },
) {
  if (action.primitive !== actual.primitive || (action.args.longPress === true) !== (actual.args?.longPress === true))
    return false;
  const locator = actual.target?.locator ?? actual.target;
  return (["text", "content_desc", "resource_id"] as const).every(
    (field) => (action.target?.[field] ?? null) === (locator?.[field] ?? null),
  );
}
