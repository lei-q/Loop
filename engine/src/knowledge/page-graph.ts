import type { Locator } from "../shared/protocol.ts";
import { Confidence, type Outcome } from "../shared/confidence.ts";
import { jaccard } from "../shared/skeleton.ts";

import type { PageKind } from "../shared/page-kind.ts";

export type { PageKind };

export type KnowledgeState = "candidate" | "trusted" | "invalid";

/** 稳定的控件定位方式：不保存坐标，执行时按这些标识在当前界面重新定位。 */
export type { Locator } from "../shared/protocol.ts";

/** 边上的动作：从起点页面到达终点页面所做的动作。 */
export interface EdgeAction {
  primitive: string;
  args: Record<string, unknown>;
  target: Locator | null;
}

export interface PageNode {
  revision?: import("./revision.ts").Revision;
  profiles?: import("./page-profile.ts").PageProfile[];
  id: string;
  name: string;
  kind: PageKind;
  /** 一个节点可以有多个指纹（同一类页面的结构变体）；同一 app 内一个指纹只对应一个节点。 */
  fingerprints: string[];
  deepLink: string | null;
  isHome: boolean;
  /** 页面的 activity；相似匹配要求 activity 相同。 */
  activity?: string | null;
  /** 每个指纹的骨架摘要，用于相似匹配；没有时只能精确匹配。 */
  sketches?: Record<string, number[]>;
  invalid: boolean;
  lastVerifiedVersion: string | null;
  annotations: string[];
}

export interface NegativeMark {
  intent: string;
  at: number;
  /** 来源标记：内置反馈包贡献的负向标注记 rollbackId，回滚时按它精确移除。 */
  source?: string;
}

export interface PageEdge {
  revision?: import("./revision.ts").Revision;
  id: string;
  from: string;
  to: string;
  action: EdgeAction;
  outcomes: Outcome[];
  invalid: boolean;
  lastVerifiedVersion: string | null;
  negatives: NegativeMark[];
}

export class KnowledgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "KnowledgeError";
    this.code = code;
  }
}

/** 负向标注的半衰期（D-13，建议默认值 3 天）。 */
export const NEGATIVE_HALF_LIFE_MS = 3 * 24 * 60 * 60 * 1000;

export interface GraphSnapshot {
  app: string;
  nodes: PageNode[];
  edges: PageEdge[];
}

/**
 * 页面图（知识上下文的聚合，D-8）：每个 app 一张，节点、边、注释、负向标注都在内部。
 * 不变量：同一 app 内一个指纹只对应一个节点；边的两端节点必须存在；节点和边只能标记失效，不能删除。
 */
export class PageGraph {
  readonly app: string;
  private readonly nodes = new Map<string, PageNode>();
  private readonly edges = new Map<string, PageEdge>();
  private readonly byFingerprint = new Map<string, string>();

  constructor(app: string) {
    this.app = app;
  }

  static fromSnapshot(s: GraphSnapshot): PageGraph {
    const g = new PageGraph(s.app);
    for (const n of s.nodes) g.addNode(n);
    for (const e of s.edges) g.addEdge(e);
    return g;
  }

  toSnapshot(): GraphSnapshot {
    return { app: this.app, nodes: [...this.nodes.values()].map((n) => structuredClone(n)), edges: [...this.edges.values()].map((e) => structuredClone(e)) };
  }

  // ---- 读取 ----

  node(id: string): PageNode | undefined {
    return this.nodes.get(id);
  }

  edge(id: string): PageEdge | undefined {
    return this.edges.get(id);
  }

  /**
   * 先按指纹精确匹配；没有命中时，在 activity 相同的有效节点中找骨架最相似的一个，
   * 相似度不低于阈值才算命中（方案第 4 节：结构指纹为主，相似度阈值待校准）。
   */
  match(fingerprint: string | null, sketch: readonly number[] | undefined, activity: string | null | undefined, threshold: number): { node: PageNode; by: "exact" | "similar"; similarity: number } | null {
    const exact = this.matchNode(fingerprint);
    if (exact) return { node: exact, by: "exact", similarity: 1 };
    if (!sketch || sketch.length === 0) return null;
    let best: { node: PageNode; similarity: number } | null = null;
    for (const n of this.nodes.values()) {
      if (n.invalid || !n.sketches) continue;
      if (activity && n.activity && n.activity !== activity) continue;
      for (const s of Object.values(n.sketches)) {
        const sim = jaccard(sketch, s);
        if (sim >= threshold && (!best || sim > best.similarity)) best = { node: n, similarity: sim };
      }
    }
    return best ? { node: best.node, by: "similar", similarity: best.similarity } : null;
  }

  /** 按指纹匹配节点（D-6：指纹由设备与感知计算，匹配在这里）；失效节点不匹配。 */
  matchNode(fingerprint: string | null): PageNode | null {
    if (!fingerprint) return null;
    const id = this.byFingerprint.get(fingerprint);
    const n = id ? this.nodes.get(id) : undefined;
    return n && !n.invalid ? n : null;
  }

  edgeState(id: string, now: number): KnowledgeState {
    const e = this.mustEdge(id);
    if (e.invalid) return "invalid";
    return new Confidence(e.outcomes).isTrusted(now) ? "trusted" : "candidate";
  }

  /**
   * 探索时选择这条边的优先级（0~1）：可信度为基础，负向标注按半衰期衰减后降低优先级，但永不为 0（只降不禁，D-13）。
   */
  edgePriority(id: string, intent: string, now: number): number {
    const e = this.mustEdge(id);
    if (e.invalid) return 0;
    const base = new Confidence(e.outcomes).score(now);
    const penalty = e.negatives
      .filter((m) => m.intent === intent)
      .reduce((p, m) => p + Math.pow(0.5, Math.max(0, now - m.at) / NEGATIVE_HALF_LIFE_MS), 0);
    return Math.max(0.01, base / (1 + penalty));
  }

  outgoing(nodeId: string): PageEdge[] {
    return [...this.edges.values()].filter((e) => e.from === nodeId && !e.invalid);
  }

  home(): PageNode | null {
    return [...this.nodes.values()].find((n) => n.isHome && !n.invalid) ?? null;
  }

  /** 从首页走到目标节点，跳过失效的节点和边。 */
  pathFromHome(targetId: string): PageEdge[] | null {
    const home = this.home();
    if (!home) return null;
    return this.pathBetween(home.id, targetId);
  }

  /**
   * 按预计耗时和近期可靠性选路。旧图没有耗时和结果时，每条边成本相同。
   * 起点不符时用它导航回流程的起点页；走不过去返回 null。
   */
  pathBetween(fromId: string, targetId: string, now = Date.now(), intent = ""): PageEdge[] | null {
    const from = this.nodes.get(fromId);
    const target = this.nodes.get(targetId);
    if (!from || from.invalid || !target || target.invalid) return null;
    if (fromId === targetId) return [];
    const prev = new Map<string, PageEdge>();
    const costs = new Map([[fromId, 0]]);
    const queue = new Set([fromId]);
    while (queue.size) {
      let cur = queue.values().next().value!;
      for (const id of queue) if (costs.get(id)! < costs.get(cur)!) cur = id;
      queue.delete(cur);
      if (cur === targetId) {
        const path: PageEdge[] = [];
        for (let at = targetId; at !== fromId; at = prev.get(at)!.from) path.unshift(prev.get(at)!);
        return path;
      }
      for (const e of this.outgoing(cur)) {
        const to = this.nodes.get(e.to);
        if (!to || to.invalid) continue;
        const samples = e.outcomes.slice(-20).flatMap(o => o.success && o.durationMs !== undefined ? [o.durationMs] : []);
        const ms = samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : 1000;
        const cost = costs.get(cur)! + Math.max(250, ms) / this.edgePriority(e.id, intent, now);
        if (!Number.isFinite(cost) || cost >= (costs.get(e.to) ?? Infinity)) continue;
        costs.set(e.to, cost);
        prev.set(e.to, e);
        queue.add(e.to);
      }
    }
    return null;
  }

  // ---- 写入（只应经知识库的入库入口调用） ----

  addNode(n: PageNode): void {
    if (this.nodes.has(n.id)) throw new KnowledgeError("duplicate_node", `节点 ${n.id} 已存在`);
    for (const fp of n.fingerprints) this.assertFingerprintFree(fp);
    if (n.isHome && this.home()) throw new KnowledgeError("duplicate_home", "每个 app 只能有一个首页节点");
    const copy = structuredClone(n);
    this.nodes.set(n.id, copy);
    for (const fp of copy.fingerprints) this.byFingerprint.set(fp, copy.id);
  }

  addFingerprint(nodeId: string, fp: string, sketch?: number[]): void {
    const n = this.mustNode(nodeId);
    if (this.byFingerprint.get(fp) === nodeId) return;
    this.assertFingerprintFree(fp);
    n.fingerprints.push(fp);
    if (sketch) n.sketches = { ...(n.sketches ?? {}), [fp]: sketch };
    this.byFingerprint.set(fp, nodeId);
  }

  updateNode(nodeId: string, patch: Partial<Pick<PageNode, "name" | "kind" | "deepLink" | "lastVerifiedVersion" | "isHome">>): void {
    const n = this.mustNode(nodeId);
    if (patch.isHome) {
      const home = this.home();
      if (home && home.id !== nodeId) throw new KnowledgeError("duplicate_home", "每个 app 只能有一个首页节点");
    }
    Object.assign(n, patch);
  }

  annotate(nodeId: string, text: string): void {
    const n = this.mustNode(nodeId);
    if (!n.annotations.includes(text)) n.annotations.push(text);
  }

  /** 节点只能标记失效，不能删除（D-8），这样 playbook 的引用永远有效。 */
  invalidateNode(nodeId: string): void {
    this.mustNode(nodeId).invalid = true;
  }

  addEdge(e: PageEdge): void {
    if (this.edges.has(e.id)) throw new KnowledgeError("duplicate_edge", `边 ${e.id} 已存在`);
    if (!this.nodes.has(e.from) || !this.nodes.has(e.to)) throw new KnowledgeError("dangling_edge", `边 ${e.id} 的端点不存在`);
    this.edges.set(e.id, structuredClone(e));
  }

  /**
   * 记录一次经过这条边的结果。成功会清除**同一类任务**的负向标注（D-13，2026-12-08 用户确认：
   * 别的任务走通了，不代表这条路适合这类任务）；不知道是哪类任务的成功不清除任何标注。
   */
  recordEdgeOutcome(edgeId: string, o: Outcome, version: string | null, intent?: string): void {
    const e = this.mustEdge(edgeId);
    if (o.runId && e.outcomes.some(sample => sample.runId === o.runId)) return;
    e.outcomes.push(version ? { ...o, appVersion: version } : o);
    if (o.success) {
      if (intent !== undefined) e.negatives = e.negatives.filter((m) => m.intent !== intent);
      if (version) e.lastVerifiedVersion = version;
    }
  }

  addNegative(edgeId: string, intent: string, at: number, source?: string): void {
    const edge = this.mustEdge(edgeId);
    if (source && edge.negatives.some(n => n.intent === intent && n.source === source)) return;
    edge.negatives.push({ intent, at, ...(source ? { source } : {}) });
  }

  /** 移除某个来源（如反馈包 rollbackId）打上的负向标注；其他运行打的不动。 */
  removeNegativesBySource(edgeId: string, source: string): number {
    const e = this.mustEdge(edgeId);
    const before = e.negatives.length;
    e.negatives = e.negatives.filter((m) => m.source !== source);
    return before - e.negatives.length;
  }

  /** 移除一条注释（回滚反馈包贡献的注释）；其他来源的同文注释不去重删除。 */
  removeAnnotation(nodeId: string, text: string): void {
    const n = this.mustNode(nodeId);
    n.annotations = n.annotations.filter((a) => a !== text);
  }

  invalidateEdge(edgeId: string): void {
    this.mustEdge(edgeId).invalid = true;
  }

  private assertFingerprintFree(fp: string): void {
    if (this.byFingerprint.has(fp)) throw new KnowledgeError("duplicate_fingerprint", `指纹 ${fp} 已对应节点 ${this.byFingerprint.get(fp)}`);
  }

  private mustNode(id: string): PageNode {
    const n = this.nodes.get(id);
    if (!n) throw new KnowledgeError("no_node", `节点 ${id} 不存在`);
    return n;
  }

  private mustEdge(id: string): PageEdge {
    const e = this.edges.get(id);
    if (!e) throw new KnowledgeError("no_edge", `边 ${id} 不存在`);
    return e;
  }
}
