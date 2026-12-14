import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PageKind } from "../shared/page-kind.ts";

/** 相似匹配的默认阈值：由真机数据初步校准（同一页面不同状态 0.98，不同页面 ≤ 0.19，见进化分册）。 */
export const DEFAULT_SIMILARITY = 0.7;
import { KnowledgeError, NEGATIVE_HALF_LIFE_MS, PageGraph, type EdgeAction, type GraphSnapshot, type PageEdge, type PageNode } from "./page-graph.ts";
import { playbookState, type Playbook, type PlaybookState } from "./playbook.ts";
import { Confidence } from "../shared/confidence.ts";
import { AppProfiles, type AppProfile } from "./app-profile.ts";
import { suspects as suspectOf } from "./pollution.ts";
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
}

/** 一次入库的变更。新节点、新边、注释、通过的结果是“正面知识”；负向标注不经裁判（D-13）。 */
export interface KnowledgeChange {
  app: string;
  nodes?: Array<Omit<PageNode, "invalid" | "annotations"> & { annotations?: string[] }>;
  fingerprints?: Array<{ nodeId: string; fingerprint: string; sketch?: number[] }>;
  nodeUpdates?: Array<{ nodeId: string; patch: Partial<Pick<PageNode, "name" | "kind" | "deepLink" | "lastVerifiedVersion" | "isHome">> }>;
  edges?: Array<{ id: string; from: string; to: string; action: EdgeAction }>;
  annotations?: Array<{ nodeId: string; text: string }>;
  /** intent：这次经过属于哪类任务（任务模板）；成功只清除同一类任务的负向标注。 */
  outcomes?: Array<{ edgeId: string; success: boolean; commit?: boolean; version?: string | null; intent?: string }>;
  negatives?: Array<{ edgeId: string; intent: string }>;
  invalidate?: { nodes?: string[]; edges?: string[] };
  /** 新 playbook（已存在同 ID 的会被忽略，只记结果）。 */
  playbooks?: Array<Omit<Playbook, "outcomes" | "invalid">>;
  /** playbook 的结果。带 runId 时表示这是某次运行给出的结果（同一次运行只记一次，由调用方保证）。 */
  playbookOutcomes?: Array<{ playbookId: string; success: boolean; runId?: string }>;
}

export interface AdmissionResult {
  app: string;
  admitted: { nodes: number; edges: number; annotations: number; outcomes: number; negatives: number; fingerprints: number };
}

const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

/**
 * 知识库：保存各 app 的页面图。唯一写入口是 admit（入库，方案 14.2 写入权限）。
 * 持久化：每个 app 一个快照文件（原子写入），另有只追加的入库日志用于审计。
 * 知识属于全局作用域，不含任何账号信息。
 */
export class KnowledgeStore {
  private readonly dir: string;
  private readonly graphs = new Map<string, PageGraph>();
  private playbooks = new Map<string, Playbook>();
  private profiles = new AppProfiles();
  /** 相似匹配阈值。 */
  readonly similarity: number;

  private constructor(dir: string, similarity: number) {
    this.dir = dir;
    this.similarity = similarity;
  }

  static open(dir: string, opts: { similarity?: number } = {}): KnowledgeStore {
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
    }
    return store;
  }

  graph(app: string): PageGraph | undefined {
    return this.graphs.get(app);
  }

  /**
   * 入库。整次变更先在副本上校验并应用，全部成功才替换并落盘；任何一处违反不变量，整次拒绝。
   */
  admit(change: KnowledgeChange, provenance: Provenance, now: number): AdmissionResult {
    if (!APP_ID.test(change.app)) throw new KnowledgeError("bad_app", `app 包名不合法：${change.app}`);
    // 页面、边、新流程这类新知识必须过双重裁判；执行模式的复用回写只记“这条流程又验证了一次”，
    // 由运行的完成核对直接判定，不生成任何新知识，所以单独放行（judged: run_verified）。
    const positive =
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
    for (const e of change.edges ?? []) g.addEdge({ ...e, outcomes: [], invalid: false, lastVerifiedVersion: null, negatives: [] } satisfies PageEdge);
    for (const a of change.annotations ?? []) g.annotate(a.nodeId, a.text);
    for (const o of change.outcomes ?? []) g.recordEdgeOutcome(o.edgeId, { at: now, success: o.success, ...(o.commit ? { commit: true } : {}) }, o.version ?? null, o.intent);
    for (const m of change.negatives ?? []) g.addNegative(m.edgeId, m.intent, now);
    for (const id of change.invalidate?.nodes ?? []) g.invalidateNode(id);
    for (const id of change.invalidate?.edges ?? []) g.invalidateEdge(id);

    // playbook：引用的页面节点必须存在于（变更后的）页面图
    const pbs = new Map([...this.playbooks].map(([k, v]) => [k, { ...v, outcomes: [...v.outcomes] }]));
    for (const p of change.playbooks ?? []) {
      if (p.app !== change.app) throw new KnowledgeError("bad_app", "playbook 的 app 与变更不一致");
      if (p.steps.length === 0) throw new KnowledgeError("empty_playbook", "playbook 没有步骤");
      for (const s of p.steps) if (!g.node(s.from) || !g.node(s.to)) throw new KnowledgeError("dangling_playbook", `playbook 引用了不存在的页面节点`);
      if (!pbs.has(p.id)) pbs.set(p.id, { ...p, outcomes: [], invalid: false });
    }
    for (const o of change.playbookOutcomes ?? []) {
      const pb = pbs.get(o.playbookId);
      if (!pb) throw new KnowledgeError("unknown_playbook", `不存在的 playbook ${o.playbookId}`);
      pb.outcomes.push({ at: now, success: o.success, ...(o.runId ? { runId: o.runId } : {}) });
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
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, `${g.app}.graph.json`);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(g.toSnapshot()));
    renameSync(tmp, file);
    if (change.playbooks?.length || change.playbookOutcomes?.length) {
      const pf = join(this.dir, "playbooks.json");
      writeFileSync(`${pf}.tmp`, JSON.stringify([...pbs.values()], null, 1));
      renameSync(`${pf}.tmp`, pf);
    }
    appendFileSync(join(this.dir, "admissions.jsonl"), JSON.stringify({ at: new Date(now).toISOString(), provenance, change }) + "\n");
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

  /** 存疑的流程（P1-6）：近期连续失败的，进复验队列。 */
  suspects(now: number): Playbook[] {
    return suspectOf(this.playbooks.values(), now);
  }

  /**
   * 复验队列：存疑（近期失败）与过期（可信但久未成功）。
   * 空闲复验直接消费它，不必先知道要跑哪个任务。
   */
  revalidationDue(now: number, opts: { staleDays?: number; limit?: number } = {}): ReturnType<typeof dueOf> {
    return dueOf(this.playbooks.values(), now, opts);
  }

  /** 前置核对：这条流程引用的页面还在不在、起点能不能认出来。 */
  playbookPrecondition(pb: Playbook): ReturnType<typeof preconditionOf> {
    return preconditionOf(pb, this.graphs.get(pb.app));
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
    return [...this.playbooks.values()]
      .filter((pb) => pb.template === template)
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
  routeBetween(app: string, fromNodeId: string, targetNodeId: string): EdgeAction[] | null {
    const path = this.graphs.get(app)?.pathBetween(fromNodeId, targetNodeId);
    return path ? path.map((e) => e.action) : null;
  }

  /** 首页节点 id；没有页面图或没有首页时为 null。 */
  homeNodeId(app: string): string | null {
    return this.graphs.get(app)?.home()?.id ?? null;
  }
}
