import { edgeDependencies, edgeVersion, nodeVersion, playbookVersion, revision, verifyEnvironment, type VerifiedEnvironment } from "./revision.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readJson, readSnapshot, withSnapshot } from "../shared/persistence.ts";
import { join } from "node:path";
import type { PageKind } from "../shared/page-kind.ts";

/** 相似匹配的默认阈值：由真机数据初步校准（同一页面不同状态 0.98，不同页面 ≤ 0.19，见进化分册）。 */
export const DEFAULT_SIMILARITY = 0.7;
import { KnowledgeError, NEGATIVE_HALF_LIFE_MS, PageGraph, type EdgeAction, type GraphSnapshot, type PageEdge, type PageNode } from "./page-graph.ts";
import { playbookState, templateKey, type Playbook, type PlaybookState } from "./playbook.ts";
import { Confidence } from "../shared/confidence.ts";
import { AppProfiles, type AppProfile } from "./app-profile.ts";
import { profileHints, recordProfile, type ProfileObservation } from "./page-profile.ts";
import { layoutOf, type AppEnvironment } from "../shared/page-features.ts";
import { dependencyFailures, suspects as suspectOf } from "./pollution.ts";
import { revalidationDue as dueOf } from "./staleness.ts";
import { checkPrecondition as preconditionOf } from "./precondition.ts";

/** 知识来自哪里（方案第 5 节：入库时标注来源）。 */
export type KnowledgeSource = "exploration" | "demonstration" | "web" | "skill" | "builtin" | "reuse";

export interface Provenance {
  source: KnowledgeSource;
  runId: string | null;
  /**
   * 正面知识必须经过裁判：dual_judge 为规则 + 模型双重裁判；maintainer 为维护方审核（内置下发）。
   * 模型接入前曾有过渡做法 rules_only（只有规则验收），模型复核接入后已取消（2026-12-07），
   * 入库日志里的旧记录仍保留这个值。
   * run_verified 只用于执行模式的复用回写：运行照已有流程走完了全部步骤、终点核对通过，
   * 这条流程仍然有效的验证结果。它只能给 playbook 记一次结果，不能用来入库新的页面、边或流程。
   */
  judged: "dual_judge" | "maintainer" | "none" | "run_verified";
  /** 来自内置反馈包的知识：记录 bundle 与回滚 ID，回滚时能精确撤销这一包贡献的内容。 */
  bundleId?: string;
  rollbackId?: string;
}

/** 一次入库的变更。新节点、新边、注释、通过的结果是“正面知识”；负向标注不经裁判（D-13）。 */
export interface KnowledgeChange {
  app: string;
  profiles?: ProfileObservation[];
  nodes?: Array<Omit<PageNode, "invalid" | "annotations"> & { annotations?: string[] }>;
  fingerprints?: Array<{ nodeId: string; fingerprint: string; sketch?: number[] }>;
  nodeUpdates?: Array<{ nodeId: string; patch: Partial<Pick<PageNode, "name" | "kind" | "deepLink" | "lastVerifiedVersion" | "isHome">> }>;
  edges?: Array<{ id: string; from: string; to: string; action: EdgeAction }>;
  annotations?: Array<{ nodeId: string; text: string }>;
  /** intent：这次经过属于哪类任务（任务模板）；成功只清除同一类任务的负向标注。 */
  outcomes?: Array<{ edgeId: string; success: boolean; commit?: boolean; version?: string | null; intent?: string; durationMs?: number; runId?: string }>;
  negatives?: Array<{ edgeId: string; intent: string; source?: string }>;
  invalidate?: { nodes?: string[]; edges?: string[] };
  /** 新 playbook（已存在同 ID 的会被忽略，只记结果）。 */
  playbooks?: Array<Omit<Playbook, "outcomes" | "invalid">>;
  playbookOutcomes?: Array<{ playbookId: string; success: boolean; runId?: string; appVersion?: string; environment?: VerifiedEnvironment }>;
}

export interface AdmissionResult {
  app: string;
  admitted: { nodes: number; edges: number; annotations: number; outcomes: number; negatives: number; fingerprints: number };
}

/** 内置反馈包带来的候选（先隔离，离线回放与只读复验通过后才晋升进知识库）。 */
export interface BuiltinCandidateRecord {
  id: string;
  bundleId: string;
  rollbackId: string;
  kind: "knowledge" | "skill";
  app: string | null;
  payload: unknown;
  state: "candidate" | "promoted" | "rolled_back";
  installedAt: string;
  promotedAt?: string;
  /** 现场验证的公共导航子图，只通过验签后的技能使用，不混入独立学习的本机图。 */
  navigationGraph?: GraphSnapshot;
  conflict?: { code: string; at: number };
  validation?: { playbookId: string; runId: string; at: number; passed: boolean; failures: number };
}

/** 每个 rollbackId 贡献了哪些节点/边/注释/负向标注/playbook：回滚只撤这些，不动其他运行的贡献。 */
export interface RollbackContribution {
  rollbackId: string;
  bundleId: string;
  apps: Record<
    string,
    {
      nodes: string[];
      edges: string[];
      annotations: Array<{ nodeId: string; text: string }>;
      negatives: Array<{ edgeId: string; intent: string; source: string }>;
    }
  >;
  playbooks: Array<{ app: string; id: string; created: boolean }>;
}

/** 反馈包里的提案只做待审展示，永远不自动安装或批准；这里只存结构字段，不依赖进化上下文。 */
export interface BuiltinProposal {
  id: string;
  kind: string;
  createdAt: string;
  evidence: { runIds: string[]; summary: string };
  trigger: string;
  state: string;
  expiresAt: string;
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
}

interface BuiltinState {
  suspended?: string[];
  signed?: Record<string, unknown>;
  candidates: BuiltinCandidateRecord[];
  contributions: RollbackContribution[];
  proposals: Array<{ bundleId: string; rollbackId: string; proposal: BuiltinProposal }>;
}

const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

/**
 * 知识库：保存各 app 的页面图。唯一写入口是 admit（入库，方案 14.2 写入权限）。
 * 持久化：每个 app 一个快照文件（原子写入），另有只追加的入库日志用于审计。
 * 以传入目录为本机知识分区，分区内再按应用和条目 ID 查询。
 */
export class KnowledgeStore {
  private readonly dir: string;
  private readonly graphs = new Map<string, PageGraph>();
  private playbooks = new Map<string, Playbook>();
  private profiles = new AppProfiles();
  private builtin: BuiltinState = { candidates: [], contributions: [], proposals: [] };
  private writes?: Map<string, string>;
  /** 相似匹配阈值。 */
  readonly similarity: number;

  private constructor(dir: string, similarity: number) {
    this.dir = dir;
    this.similarity = similarity;
  }

  static open(dir: string, opts: { similarity?: number } = {}): KnowledgeStore {
    return readSnapshot(dir, () => KnowledgeStore.load(dir, opts));
  }

  private static load(dir: string, opts: { similarity?: number }): KnowledgeStore {
    const store = new KnowledgeStore(dir, opts.similarity ?? DEFAULT_SIMILARITY);
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".graph.json")) continue;
        const snap = JSON.parse(readFileSync(join(dir, f), "utf8")) as GraphSnapshot;
        store.graphs.set(snap.app, PageGraph.fromSnapshot(snap));
      }
      const pf = join(dir, "playbooks.json");
      if (existsSync(pf)) for (const pb of JSON.parse(readFileSync(pf, "utf8")) as Playbook[]) store.playbooks.set(pb.id, pb);
      const af = join(dir, "app-profiles.json");
      if (existsSync(af)) store.profiles = new AppProfiles(JSON.parse(readFileSync(af, "utf8")) as AppProfile[]);
      const bf = join(dir, "builtin.json");
      if (existsSync(bf)) {
        try {
          const raw = JSON.parse(readFileSync(bf, "utf8")) as Partial<BuiltinState>;
          store.builtin = {
            suspended: Array.isArray(raw.suspended) ? raw.suspended : [],
            signed: raw.signed,
            candidates: Array.isArray(raw.candidates) ? raw.candidates : [],
            contributions: Array.isArray(raw.contributions) ? raw.contributions : [],
            proposals: Array.isArray(raw.proposals) ? raw.proposals : [],
          };
        } catch {
          // 损坏的候选文件按空处理，不影响既有知识
        }
      }
    }
    return store;
  }

  /** 多个宿主可能同时结束。持锁后读取最新快照，整个批次验证完成才替换本实例。 */
  transaction<T>(work: (draft: KnowledgeStore) => T): T {
    if (this.writes) return work(this);
    const { draft, result } = withSnapshot(this.dir, writes => {
      const draft = KnowledgeStore.load(this.dir, { similarity: this.similarity });
      draft.writes = writes;
      const result = work(draft);
      if (result instanceof Promise) throw new Error("知识事务只支持同步操作");
      draft.writes = undefined;
      return { draft, result };
    });
    this.graphs.clear();
    for (const [app, graph] of draft.graphs) this.graphs.set(app, graph);
    this.playbooks = draft.playbooks;
    this.profiles = draft.profiles;
    this.builtin = draft.builtin;
    return result;
  }

  graph(app: string): PageGraph | undefined {
    return this.graphs.get(app);
  }

  /**
   * 入库。整次变更先在副本上校验并应用，全部成功才替换并落盘；任何一处违反不变量，整次拒绝。
   */
  admit(change: KnowledgeChange, provenance: Provenance, now: number): AdmissionResult {
    if (!APP_ID.test(change.app)) throw new KnowledgeError("bad_app", `app 包名不合法：${change.app}`);
    if (!this.writes) return this.transaction(s => s.admit(change, provenance, now));
    // 页面、边、新流程这类新知识必须过双重裁判；执行模式的复用回写只记“这条流程又验证了一次”，
    // 由运行的完成核对直接判定，不生成任何新知识，所以单独放行（judged: run_verified）。
    const positive =
      (change.profiles?.length ?? 0) +
      (change.nodes?.length ?? 0) +
      (change.fingerprints?.length ?? 0) +
      (change.nodeUpdates?.length ?? 0) +
      (change.edges?.length ?? 0) +
      (change.annotations?.length ?? 0) +
      (change.outcomes?.filter((o) => o.success).length ?? 0) +
      (change.playbooks?.length ?? 0);
    if (positive > 0 && provenance.judged !== "dual_judge" && provenance.judged !== "maintainer") {
      throw new KnowledgeError("not_judged", "正面知识必须经过双重裁判（或由维护方审核）才能入库");
    }
    const verifiedReuse = change.playbookOutcomes?.filter((o) => o.success).length ?? 0;
    if (verifiedReuse > 0 && provenance.judged !== "dual_judge" && provenance.judged !== "maintainer" && provenance.judged !== "run_verified") {
      throw new KnowledgeError("not_judged", "playbook 的复用成功要么由裁判入库，要么来自执行模式的运行核对（run_verified）");
    }

    const current = this.graphs.get(change.app);
    const g = current ? PageGraph.fromSnapshot(current.toSnapshot()) : new PageGraph(change.app);
    for (const n of change.nodes ?? []) g.addNode({ ...n, invalid: false, annotations: n.annotations ?? [] });
    for (const f of change.fingerprints ?? []) g.addFingerprint(f.nodeId, f.fingerprint, f.sketch);
    for (const u of change.nodeUpdates ?? []) g.updateNode(u.nodeId, u.patch);
    const touched = new Set([
      ...(change.nodes ?? []).map(n => n.id),
      ...(change.fingerprints ?? []).map(f => f.nodeId),
      ...(change.nodeUpdates ?? []).map(u => u.nodeId),
    ]);
    for (const id of touched) {
      const node = g.node(id)!;
      const version = nodeVersion(node);
      if (!current?.node(id) || current.node(id)?.revision?.version !== version) node.revision = revision(version, provenance, now);
    }
    for (const e of change.edges ?? []) g.addEdge({ ...e, revision: revision(edgeVersion(e), provenance, now),
      outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] } satisfies PageEdge);
    for (const a of change.annotations ?? []) g.annotate(a.nodeId, a.text);
    for (const o of change.outcomes ?? []) {
      g.recordEdgeOutcome(o.edgeId, { at: now, success: o.success, runId: o.runId, durationMs: o.durationMs,
        ...(o.commit ? { commit: true } : {}) }, o.version ?? null, o.intent);
    }
    for (const sample of change.profiles ?? []) {
      const node = g.matchNode(sample.fingerprint);
      if (!node || !provenance.runId) continue;
      const evidence = { runId: provenance.runId, verifiedAt: now, layout: sample.features.layout,
        locale:sample.environment.locale, appVersion:sample.environment.version };
      verifyEnvironment(node.revision, evidence);
      for (const outcome of change.outcomes ?? []) {
        const edge = g.edge(outcome.edgeId);
        if (edge?.from === node.id && outcome.success && outcome.runId === provenance.runId) verifyEnvironment(edge.revision, evidence);
      }
      const source = provenance.source === "demonstration" || provenance.source === "builtin" ? provenance.source : "exploration";
      recordProfile(node, sample, { runId: provenance.runId, source, at: now, success: true,
        ...(provenance.rollbackId ? { rollbackId: provenance.rollbackId } : {}) });
    }
    for (const m of change.negatives ?? []) g.addNegative(m.edgeId, m.intent, now, m.source);
    for (const id of change.invalidate?.nodes ?? []) g.invalidateNode(id);
    for (const id of change.invalidate?.edges ?? []) g.invalidateEdge(id);

    // playbook：引用的页面节点必须存在于（变更后的）页面图
    const pbs = new Map([...this.playbooks].map(([k, v]) => [k, { ...v, outcomes: [...v.outcomes],
      ...(v.revision ? { revision: structuredClone(v.revision) } : {}) }]));
    for (const p of change.playbooks ?? []) {
      if (p.app !== change.app) throw new KnowledgeError("bad_app", "playbook 的 app 与变更不一致");
      if (p.steps.length === 0) throw new KnowledgeError("empty_playbook", "playbook 没有步骤");
      for (const s of p.steps) if (!g.node(s.from) || !g.node(s.to)) throw new KnowledgeError("dangling_playbook", `playbook 引用了不存在的页面节点`);
      const previous = pbs.get(p.id);
      const version = playbookVersion(p);
      if (previous && (previous.app !== p.app || playbookVersion(previous) !== version)) {
        throw new KnowledgeError("playbook_conflict", "同一流程编号已绑定其他步骤或应用");
      }
      if (!previous) pbs.set(p.id, { app:p.app, id:p.id, template:p.template, steps:structuredClone(p.steps),
        revision: revision(version, provenance, now), dependencies: edgeDependencies(g, p.steps), outcomes: [], invalid: false });
    }
    for (const o of change.playbookOutcomes ?? []) {
      const pb = pbs.get(o.playbookId);
      if (!pb) throw new KnowledgeError("unknown_playbook", `不存在的 playbook ${o.playbookId}`);
      if (pb.app !== change.app) throw new KnowledgeError("bad_app", "流程结果与应用不一致");
      if (o.runId && pb.outcomes.some(prev => prev.runId === o.runId)) continue;
      if (o.success && o.environment && o.runId === o.environment.runId && o.appVersion === o.environment.appVersion) {
        verifyEnvironment(pb.revision, o.environment);
      }
      pb.outcomes.push({ at: now, success: o.success, ...(o.runId ? { runId: o.runId } : {}),
        ...(o.appVersion ? { appVersion: o.appVersion } : {}) });
    }

    this.persist(g, change, provenance, now, pbs);
    this.graphs.set(change.app, g);
    this.playbooks = pbs;
    return {
      app: change.app,
      admitted: {
        nodes: change.nodes?.length ?? 0,
        edges: change.edges?.length ?? 0,
        annotations: change.annotations?.length ?? 0,
        outcomes: change.outcomes?.length ?? 0,
        negatives: change.negatives?.length ?? 0,
        fingerprints: change.fingerprints?.length ?? 0,
      },
    };
  }

  private persist(g: PageGraph, change: KnowledgeChange, provenance: Provenance, now: number, pbs: Map<string, Playbook>): void {
    this.persistGraphFile(g);
    if (change.playbooks?.length || change.playbookOutcomes?.length) {
      this.writes!.set("playbooks.json", JSON.stringify([...pbs.values()], null, 1));
    }
    const log = "admissions.jsonl";
    const pending = this.writes!.get(log);
    const audit = pending ? JSON.parse(pending) : { offset: statSync(join(this.dir, log), { throwIfNoEntry: false })?.size ?? 0, lines: "" };
    audit.lines += JSON.stringify({ at: new Date(now).toISOString(), provenance, change }) + "\n";
    this.writes!.set(log, JSON.stringify(audit));
  }

  // ---- 供任务执行使用的查询 ----

  /**
   * 负向标注提示：这个页面上对这类任务走过弯路的出边。按时间衰减（半衰期 3 天），衰减到 0.25 以下就不再提示；
   * 只提示、不禁止（D-13）。
   */
  negativeHints(app: string, nodeId: string, intent: string, now: number): Array<{ label: string; toName: string }> {
    const g = this.graphs.get(app);
    if (!g) return [];
    return g
      .outgoing(nodeId)
      .filter((e) => e.negatives.some((m) => m.intent === intent && Math.pow(0.5, Math.max(0, now - m.at) / NEGATIVE_HALF_LIFE_MS) >= 0.25))
      .map((e) => ({ label: e.action.target?.text ?? e.action.target?.content_desc ?? e.action.primitive, toName: g.node(e.to)?.name ?? e.to }));
  }

  /** 这个 app 的栏目标签（app profile，P1-5）；没有配置时为空表。 */
  sectionTabs(app: string | null): readonly string[] {
    return this.profiles.sectionTabs(app);
  }

  pageHints(app: string, fingerprint: string | null, environment: AppEnvironment,
    screen: { width: number; height: number } | undefined, goal: string, now: number): string[] {
    const graph = this.graphs.get(app);
    const node = graph?.matchNode(fingerprint);
    return node && graph ? profileHints(graph, node, environment, layoutOf(screen), goal, now) : [];
  }

  /** 存疑的流程（P1-6）：近期连续失败的，进复验队列。 */
  suspects(now: number): Playbook[] {
    return suspectOf(this.playbooks.values(), now);
  }

  /**
   * 复验队列：存疑（近期失败）与过期（可信但久未成功）。
   * 空闲复验直接消费它，不必先知道要跑哪个任务。
   */
  revalidationDue(now: number, opts: { staleDays?: number; limit?: number } = {}): ReturnType<typeof dueOf> {
    return dueOf(this.playbooks.values(), now, {
      ...opts, dependencyFailures: pb => dependencyFailures(pb, this.graphs.get(pb.app), now),
    });
  }

  /** 前置核对：这条流程引用的页面还在不在、起点能不能认出来。 */
  playbookPrecondition(pb: Playbook, now?: number): ReturnType<typeof preconditionOf> {
    const graph = this.graphs.get(pb.app);
    const check = preconditionOf(pb, graph);
    if (check.ok && now !== undefined && dependencyFailures(pb, graph, now)) {
      return {ok:false, problems:["流程依赖的导航边连续失败，等待复验"]};
    }
    return check;
  }

  /** 全部流程（含失效的，由调用方自行过滤）：泛化报告与维护工具要用。 */
  allPlaybooks(): Playbook[] {
    return [...this.playbooks.values()];
  }

  playbook(id: string): Playbook | undefined {
    return this.playbooks.get(id);
  }

  /** 按任务模板召回 playbook：去掉失效的，可信的在前，同状态按成功率排序。 */
  findPlaybooks(template: string, now: number): Array<{ playbook: Playbook; state: PlaybookState }> {
    // 同状态按置信度分数排序（随时间衰减、失败加权）：刚失败过的旧做法排在刚学会的新做法后面（真机发现：按次数会打平）
    const score = (pb: Playbook) => new Confidence(pb.outcomes).score(now);
    const key = templateKey(template);
    return [...this.playbooks.values()]
      .filter((pb) => templateKey(pb.template) === key)
      .map((pb) => ({ playbook: pb, state: playbookState(pb, now) }))
      .filter((x) => x.state !== "invalid")
      .sort((a, b) => (a.state === b.state ? score(b.playbook) - score(a.playbook) : a.state === "trusted" ? -1 : 1));
  }

  /** 按指纹找节点，找不到时按骨架相似度找（指纹含包名，跨 app 也不会冲突）。 */
  lookup(
    app: string,
    fingerprint: string | null,
    sketch?: readonly number[],
    activity?: string | null,
  ): { nodeId: string; kind: PageKind; name: string; matchedBy: "exact" | "similar"; similarity: number } | null {
    const m = this.graphs.get(app)?.match(fingerprint, sketch, activity, this.similarity);
    return m ? { nodeId: m.node.id, kind: m.node.kind, name: m.node.name, matchedBy: m.by, similarity: m.similarity } : null;
  }

  deepLinkFor(fingerprint: string): string | null {
    for (const g of this.graphs.values()) {
      const n = g.matchNode(fingerprint);
      if (n) return n.deepLink;
    }
    return null;
  }

  /** 从首页走到该页面的动作序列；不知道路径时为 null。 */
  pathFromHome(fingerprint: string): EdgeAction[] | null {
    for (const g of this.graphs.values()) {
      const n = g.matchNode(fingerprint);
      if (!n) continue;
      const path = g.pathFromHome(n.id);
      return path ? path.map((e) => e.action) : null;
    }
    return null;
  }

  /** 当前页面 → 目标页面：沿页面图里记过的动作走的最短路径；走不过去返回 null。 */
  routeBetween(app: string, fromNodeId: string, targetNodeId: string, intent = ""): EdgeAction[] | null {
    const path = this.graphs.get(app)?.pathBetween(fromNodeId, targetNodeId, Date.now(), intent);
    return path ? path.map((e) => e.action) : null;
  }

  /** 首页节点 id；没有页面图或没有首页时为 null。 */
  homeNodeId(app: string): string | null {
    return this.graphs.get(app)?.home()?.id ?? null;
  }

  // ---- 内置反馈包候选与回滚（12-15 计划 Task 10） ----

  /** 写入候选：只进候选表，不碰页面图与 playbook；同一候选 ID 幂等跳过。 */
  installBuiltinCandidates(
    items: readonly { id: string; bundleId: string; rollbackId: string; kind: "knowledge" | "skill"; app: string | null; payload: unknown; installedAt: string }[],
    signed?: { id: string; bundle: unknown },
  ): { installed: string[]; skipped: string[] } {
    if (!this.writes) return this.transaction(s => s.installBuiltinCandidates(items, signed));
    const installed: string[] = [];
    const skipped: string[] = [];
    for (const item of items) {
      if (this.builtin.candidates.some(c => c.id === item.id && (c.bundleId === item.bundleId || c.rollbackId === item.rollbackId))) {
        skipped.push(item.id);
        continue;
      }
      this.builtin.candidates.push({ ...structuredClone(item), state: "candidate" });
      installed.push(item.id);
    }
    if (installed.length > 0) {
      if (signed) (this.builtin.signed ??= {})[signed.id] = structuredClone(signed.bundle);
      this.persistBuiltin();
    }
    return { installed, skipped };
  }

  signedBundle(id: string): unknown {
    return structuredClone(this.builtin.signed?.[id]);
  }

  isSuspended(id: string): boolean {
    return this.builtin.suspended?.includes(id) ?? false;
  }

  /** 空闲轮询只读这一项，按当前授权时间判断是否提前检查轨迹。 */
  static lastIncidentStart(dir: string): number {
    try {
      const at = readJson(join(dir, "incident-start.json"), 0);
      return Number.isSafeInteger(at) ? at : 0;
    } catch {
      return 0;
    }
  }

  /** 严重偏离先在本机停止使用，不依赖是否授权贡献或能否联网。 */
  suspendBuiltin(id: string, startedAt?: number): void {
    if (!this.writes) return this.transaction(s => s.suspendBuiltin(id, startedAt));
    if (!this.builtin.signed?.[id] || this.isSuspended(id)) return;
    (this.builtin.suspended ??= []).push(id);
    this.persistBuiltin();
    if (startedAt && Number.isSafeInteger(startedAt)) this.writes.set("incident-start.json", JSON.stringify(startedAt));
  }

  /** 只有实际只读运行的结果可以激活自动召回；不复制到可被 curator 编辑的本地技能库。 */
  recordBuiltinTrial(id: string, bundleId: string, playbookId: string, runId: string, passed: boolean, at: number, graph?: GraphSnapshot): boolean {
    if (!this.writes) return this.transaction(s => s.recordBuiltinTrial(id, bundleId, playbookId, runId, passed, at, graph));
    if (this.isSuspended(bundleId)) return false;
    const c = this.builtin.candidates.find(c => c.id === id && c.bundleId === bundleId && c.kind === "skill" && c.state !== "rolled_back");
    if (!c || c.validation?.runId === runId || (c.validation && c.validation.at > at)) return false;
    c.validation = {playbookId,runId,at,passed,failures: passed ? 0 : (c.validation?.failures ?? 0) + 1};
    if (passed) {
      c.state = "promoted";
      c.promotedAt = new Date(at).toISOString();
      if (graph) c.navigationGraph = PageGraph.fromSnapshot(graph).toSnapshot();
    } else {
      c.state = "candidate";
      delete c.navigationGraph;
      delete c.promotedAt;
    }
    this.persistBuiltin();
    return true;
  }

  listBuiltinCandidates(filter: { state?: BuiltinCandidateRecord["state"]; bundleId?: string } = {}): BuiltinCandidateRecord[] {
    return this.builtin.candidates
      .filter((c) => (filter.state === undefined || c.state === filter.state) && (filter.bundleId === undefined || c.bundleId === filter.bundleId))
      .map((c) => structuredClone(c));
  }

  /** 记录反馈包带来的提案：只保存为待审，不自动批准或安装。 */
  recordBuiltinProposals(bundleId: string, rollbackId: string, proposals: readonly BuiltinProposal[]): number {
    if (!this.writes) return this.transaction(s => s.recordBuiltinProposals(bundleId, rollbackId, proposals));
    let added = 0;
    for (const proposal of proposals) {
      if (this.builtin.proposals.some((p) => p.bundleId === bundleId && p.proposal.id === proposal.id)) continue;
      this.builtin.proposals.push({ bundleId, rollbackId, proposal: structuredClone({ ...proposal, state: "pending" }) });
      added++;
    }
    if (added > 0) this.persistBuiltin();
    return added;
  }

  pendingBuiltinProposals(): Array<{ bundleId: string; rollbackId: string; proposal: BuiltinProposal }> {
    return this.builtin.proposals.map((p) => structuredClone(p));
  }

  /**
   * 候选晋升：只有候选状态才能晋升；知识候选按维护方审核过的内置来源入库，并记下这一包贡献了什么，
   * 供按 rollbackId 精确回滚。与现有可信知识冲突时拒绝晋升，不覆盖已有内容。
   * 技能候选只把状态标为 promoted 并把内容交回调用方（由技能登记表安装）。
   */
  promoteBuiltinCandidate(id: string, opts: { now: number; bundleId?: string }): { ok: boolean; error?: string; kind?: "knowledge" | "skill"; payload?: unknown } {
    if (!this.writes) return this.transaction(s => s.promoteBuiltinCandidate(id, opts));
    const matching = this.builtin.candidates.filter(c => c.id === id && (!opts.bundleId || c.bundleId === opts.bundleId));
    if (matching.length > 1) return { ok: false, error: "请指定候选来源包" };
    const cand = matching[0];
    if (!cand) return { ok: false, error: `没有这个内置候选：${id}` };
    if (this.isSuspended(cand.bundleId)) return { ok: false, error: "来源包已停用" };
    if (cand.state !== "candidate") return { ok: false, error: `候选 ${id} 当前是 ${cand.state}，不能再次晋升` };
    if (cand.kind === "skill") {
      cand.state = "promoted";
      cand.promotedAt = new Date(opts.now).toISOString();
      this.persistBuiltin();
      return { ok: true, kind: "skill", payload: structuredClone(cand.payload) };
    }
    const raw = cand.payload as KnowledgeChange | null;
    if (!raw || typeof raw !== "object" || typeof raw.app !== "string") return { ok: false, error: "知识候选内容不合法" };
    const change: KnowledgeChange = {
      ...raw,
      ...(raw.negatives ? { negatives: raw.negatives.map((n) => ({ ...n, source: cand.rollbackId })) } : {}),
    };
    const createdPlaybooks = new Set((change.playbooks ?? []).filter((p) => !this.playbooks.has(p.id)).map((p) => p.id));
    const provenance: Provenance = { source: "builtin", runId: null, judged: "maintainer", bundleId: cand.bundleId, rollbackId: cand.rollbackId };
    try {
      this.admit(change, provenance, opts.now);
    } catch (e) {
      if (e instanceof KnowledgeError) {
        cand.conflict = { code:e.code, at:opts.now };
        this.persistBuiltin();
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    delete cand.conflict;
    const contribution =
      this.builtin.contributions.find((c) => c.rollbackId === cand.rollbackId) ??
      ({ rollbackId: cand.rollbackId, bundleId: cand.bundleId, apps: {}, playbooks: [] } satisfies RollbackContribution);
    const appRow = (contribution.apps[change.app] ??= { nodes: [], edges: [], annotations: [], negatives: [] });
    for (const n of change.nodes ?? []) appRow.nodes.push(n.id);
    for (const e of change.edges ?? []) appRow.edges.push(e.id);
    for (const a of change.annotations ?? []) appRow.annotations.push({ nodeId: a.nodeId, text: a.text });
    for (const m of change.negatives ?? []) appRow.negatives.push({ edgeId: m.edgeId, intent: m.intent, source: cand.rollbackId });
    for (const p of change.playbooks ?? []) contribution.playbooks.push({ app: change.app, id: p.id, created: createdPlaybooks.has(p.id) });
    if (!this.builtin.contributions.some((c) => c.rollbackId === cand.rollbackId)) this.builtin.contributions.push(contribution);
    cand.state = "promoted";
    cand.promotedAt = new Date(opts.now).toISOString();
    this.persistBuiltin();
    return { ok: true, kind: "knowledge" };
  }

  /**
   * 按回滚 ID 精确撤销一个反馈包贡献的内容：节点/边标为失效（知识不变量：只失效不删除），
   * 负向标注按来源移除，注释删掉本包加的，playbook 只删除本包新建且没有本地运行结果的，
   * 本地运行已经用过的 playbook 只标失效，保留其他运行的贡献。
   */
  rollbackBuiltinBundle(
    rollbackId: string,
    _now: number,
  ): { ok: boolean; error?: string; rolledBack: { nodes: number; edges: number; playbooks: number; negatives: number; annotations: number } } {
    if (!this.writes) return this.transaction(s => s.rollbackBuiltinBundle(rollbackId, _now));
    const rolledBack = { nodes: 0, edges: 0, playbooks: 0, negatives: 0, annotations: 0 };
    const before = this.builtin.proposals.length;
    this.builtin.proposals = this.builtin.proposals.filter(p => p.rollbackId !== rollbackId);
    const contribution = this.builtin.contributions.find((c) => c.rollbackId === rollbackId);
    if (!contribution) {
      const affected = this.builtin.candidates.filter(c => c.rollbackId === rollbackId && c.state !== "rolled_back");
      if (!affected.length && this.builtin.proposals.length === before) return { ok: false, error: `没有回滚记录：${rollbackId}`, rolledBack };
      for (const c of affected) {
        c.state = "rolled_back";
        rolledBack.nodes += c.navigationGraph?.nodes.length ?? 0;
        rolledBack.edges += c.navigationGraph?.edges.length ?? 0;
        delete c.navigationGraph;
      }
      this.persistBuiltin();
      return {ok:true, rolledBack};
    }
    for (const [app, row] of Object.entries(contribution.apps)) {
      const g = this.graphs.get(app);
      if (!g) continue;
      for (const id of row.nodes) {
        if (!g.node(id) || g.node(id)!.invalid) continue;
        g.invalidateNode(id);
        rolledBack.nodes++;
      }
      for (const id of row.edges) {
        if (!g.edge(id) || g.edge(id)!.invalid) continue;
        g.invalidateEdge(id);
        rolledBack.edges++;
      }
      for (const a of row.annotations) {
        if (!g.node(a.nodeId)) continue;
        const before = g.node(a.nodeId)!.annotations.length;
        g.removeAnnotation(a.nodeId, a.text);
        if (g.node(a.nodeId)!.annotations.length < before) rolledBack.annotations++;
      }
      for (const m of row.negatives) {
        if (!g.edge(m.edgeId)) continue;
        rolledBack.negatives += g.removeNegativesBySource(m.edgeId, m.source);
      }
      this.persistGraphFile(g);
    }
    let playbooksChanged = false;
    for (const pb of contribution.playbooks) {
      if (!pb.created) continue;
      const existing = this.playbooks.get(pb.id);
      if (!existing) continue;
      if (existing.outcomes.some((o) => o.runId)) {
        existing.invalid = true;
      } else {
        this.playbooks.delete(pb.id);
      }
      playbooksChanged = true;
      rolledBack.playbooks++;
    }
    if (playbooksChanged) this.persistPlaybooks();
    for (const c of this.builtin.candidates) if (c.rollbackId === rollbackId) {
      c.state = "rolled_back";
      delete c.navigationGraph;
    }
    this.builtin.contributions = this.builtin.contributions.filter((c) => c.rollbackId !== rollbackId);
    this.persistBuiltin();
    return { ok: true, rolledBack };
  }

  private persistBuiltin(): void {
    this.writes!.set("builtin.json", JSON.stringify(this.builtin, null, 1));
  }

  private persistGraphFile(g: PageGraph): void {
    this.writes!.set(`${g.app}.graph.json`, JSON.stringify(g.toSnapshot()));
  }

  private persistPlaybooks(): void {
    this.writes!.set("playbooks.json", JSON.stringify([...this.playbooks.values()], null, 1));
  }
}
