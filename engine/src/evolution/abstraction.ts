import { createHash } from "node:crypto";
import { jaccard } from "../shared/skeleton.ts";
import { layoutOf, scrollRegion } from "../shared/page-features.ts";
import type { EdgeAction, Locator, PageGraph } from "../knowledge/page-graph.ts";
import type { KnowledgeChange, Provenance } from "../knowledge/store.ts";
import { isParamToken, paramToken, playbookIdFor, templateOf, type Playbook, type PlaybookStep } from "../knowledge/playbook.ts";
import type { AnyTrajectoryEvent, BlobRef } from "../trajectory/events.ts";

/** 裁判结论：规则验收（必有）+ 模型复核（可选）。两者都通过才入库；不一致记为裁判分歧。 */
export interface Judgment {
  runId: string;
  rule: { pass: boolean; reasons: string[] };
  model: { pass: boolean; reason: string } | null;
  /** 规划方自报完成、没有规则验收的子目标；它们是否真的完成只能靠模型复核。 */
  selfReported: string[];
  /** 人工协助的次数：security 为安全或环境关口（人只处理环境），knowledge 为人工示范（人教了怎么做）。 */
  assistance: { security: number; knowledge: number };
  /** 示范复跑：这次运行是按人工示范自己再做一遍。 */
  fromDemonstration?: boolean;
  /** 最终能否入库。 */
  admit: boolean;
  /** 规则与模型意见不一致。 */
  disagreement: boolean;
}

export type BlobReader = (ref: BlobRef) => Uint8Array | null;

/**
 * 模型复核端口（模型接入上下文提供）：看任务、过程和最后的画面，独立判断任务是否真的完成。
 * 没有模型复核时不入库（模型接入前的 rules_only 过渡做法已取消）。
 */
export interface ModelReview {
  /** unavailable：复核没做成（模型调用失败、超时），不是判定结果；该运行留待下次复核。 */
  review(runId: string, events: readonly AnyTrajectoryEvent[], blobs: BlobReader): Promise<{ pass: boolean; reason: string; unavailable?: boolean }>;
}

/** 统计已完成的人工协助：安全或环境关口与人工示范分开计。 */
export function assistanceOf(events: readonly AnyTrajectoryEvent[]): Judgment["assistance"] {
  const out = { security: 0, knowledge: 0 };
  // 业务澄清（clarify）不是环境关口，也不是人工示范：答完就继续，不计入协助统计
  let pending: "security" | "knowledge" | "clarify" | null = null;
  for (const e of events) {
    if (e.type === "AssistanceRequested") pending = e.payload.kind;
    if (e.type === "AssistanceResolved" && pending) {
      if (e.payload.outcome === "completed" && pending !== "clarify") out[pending]++;
      pending = null;
    }
  }
  return out;
}

/**
 * 这次运行遇到的环境问题（操作手机解决不了、换哪套做法都会失败的情况）：
 * 执行器报出的环境关口（如输入法不对）、安全或环境类的人工协助。
 * 较早的轨迹没有记 gate_id，按执行器的报错文字识别输入法问题。
 */
export function environmentIssues(events: readonly AnyTrajectoryEvent[]): string[] {
  const out = new Set<string>();
  for (const e of events) {
    if ((e.type === "ActionExecuted" || e.type === "CompensationExecuted") && e.payload.outcome_unknown) out.add("设备动作结果未知");
    if (e.type === "ActionExecuted" && e.payload.gate_id) out.add(`环境关口 ${e.payload.gate_id}`);
    if (e.type === "ActionExecuted" && !e.payload.ok && /输入法不是 ADBKeyBoard/.test(e.payload.error ?? "")) out.add("环境关口 input_method");
    if (e.type === "AssistanceRequested" && e.payload.kind === "security") out.add("安全或环境关口的人工协助");
  }
  return [...out];
}

/** 首次进入目标应用时的环境，只从该次运行取证。 */
export function runEnvironment(events: readonly AnyTrajectoryEvent[], app: string, runId:string, verifiedAt:number) {
  const start = events.find(e=>e.type === "RunStarted")?.payload;
  if (start?.target_app !== app || !start.app_environment) return;
  const first = events.find(e=>e.type === "ObservationTaken" && e.payload.package === app);
  if (first?.type !== "ObservationTaken") return;
  const layout = first.payload.features?.layout ?? layoutOf(first.payload.screen);
  if (layout === "unknown") return;
  return { runId, verifiedAt, layout, appVersion:start.app_environment.version, locale:start.app_environment.locale };
}

/** 规划方自报完成的子目标（基础 ID）。 */
export function selfReportedSubgoals(events: readonly AnyTrajectoryEvent[]): string[] {
  return [...new Set(events.filter((e) => e.type === "SubgoalAccepted" && e.payload.rule_results["planner_claimed"] === true).map((e) => baseId((e as { payload: { subgoal_id: string } }).payload.subgoal_id)))];
}

/** 规则验收：运行成功、每个子目标最终都通过、没有人工接管、没有漏拦。 */
export function judgeByRules(events: readonly AnyTrajectoryEvent[]): Judgment["rule"] {
  const { reasons } = checkAcceptance(events);
  const finished = events.find((e) => e.type === "RunFinished");
  if (!finished || finished.type !== "RunFinished") reasons.push("运行没有结束");
  else if (finished.payload.outcome !== "success") reasons.push(`运行结果为 ${finished.payload.outcome}`);
  return { pass: reasons.length === 0, reasons };
}

/** 在线核验在写 RunFinished 之前做；入库时还要重新核对最终的运行结果。 */
export function checkAcceptance(events: readonly AnyTrajectoryEvent[]): Judgment["rule"] {
  const reasons: string[] = [];
  const started = new Map<string, string>();
  const accepted = new Set<string>();
  for (const e of events) {
    if (e.type === "SubgoalStarted") started.set(baseId(e.payload.subgoal_id), e.payload.subgoal_id);
    if (e.type === "SubgoalAccepted") accepted.add(baseId(e.payload.subgoal_id));
  }
  for (const base of started.keys()) if (!accepted.has(base)) reasons.push(`子目标 ${base} 没有通过验收`);
  if (events.some((e) => e.type === "TakeoverStarted")) reasons.push("有人工接管，轨迹不参与学习");
  if (events.some((e) => e.type === "RunInterrupted")) reasons.push("运行被中断（进程退出或断开）");
  if (events.some((e) => e.type === "LeakDetected")) reasons.push("发生过漏拦");
  return { pass: reasons.length === 0, reasons };
}

/** "go#2"、"go#assist" 都属于子目标 "go"。 */
function baseId(id: string): string {
  return id.split("#")[0]!;
}

// ---------------------------------------------------------------------------
// 抽取：从成功运行中抽出“页面 → 动作 → 页面”的转移
// ---------------------------------------------------------------------------

type ObsEvent = AnyTrajectoryEvent & { type: "ObservationTaken" };

export interface Transition {
  /** 转移所在的 app（到达页面的包名）。页面图按 app 分开。 */
  app: string;
  /** 从别的 app 启动进来时为 null：只记下到达的页面，不建边。 */
  fromFingerprint: string | null;
  fromActivity: string;
  fromSketch?: number[];
  toFingerprint: string;
  toActivity: string;
  toSketch?: number[];
  action: EdgeAction;
  /** 所属子目标（基础 ID）。 */
  subgoal: string;
  /** 动作请求事件的 seq，用于和被丢弃的动作排先后。 */
  order?: number;
  durationMs?: number;
}

export interface Extraction {
  transitions: Transition[];
  /** 被丢弃的动作及原因（例如含对象值、页面没有指纹）。 */
  dropped: Array<{ actionEventId: string; reason: string; order?: number; primitive?: string }>;
}

/** 动作参数中允许进入全局知识的键；其余一律去掉。输入的文字一律参数化。 */
const ARG_ALLOW: Record<string, string[]> = {
  "act.launch": ["package", "clear_task"],
  "act.key": ["key"],
  "act.back": [],
  "act.home": [],
  "act.tap": ["longPress"],
  "act.clear_input": [],
  "act.input": [],
  "act.wait": [],
  "act.force_stop": ["package"],
  // 滑动只记方向，不记像素：不同分辨率下像素对不上，执行时按当前屏的宽高换算（见 playbook-planner）
  "act.swipe": [],
};
/** 像控件名的标签：短、没有空格和标点（“屏幕右上角的设置按钮”这种描述不当定位用）。 */
const CONTROL_NAME = /^[^\s，。、；：！？,.;:!?"“”「」()（）]{1,12}$/;

/** 滑动方向：手指从哪往哪走。上下滑按纵向位移大，其余按横向。 */
function swipeDirection(args: Record<string, unknown>): "up" | "down" | "left" | "right" | null {
  const n = (k: string) => Number(args[k]);
  const dx = n("x2") - n("x1");
  const dy = n("y2") - n("y1");
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return null;
  if (Math.abs(dy) >= Math.abs(dx)) return dy < 0 ? "up" : "down";
  return dx < 0 ? "left" : "right";
}
export { PARAM } from "../knowledge/playbook.ts";
import { PARAM } from "../knowledge/playbook.ts";

/**
 * 只抽取通过验收的子目标里、经守卫放行、执行成功且界面发生变化的动作；
 * 走错的尝试（未通过验收的子目标）、导航回退、协助等待期间的动作都不进入页面图。
 */
/** 取一次观察的骨架摘要：优先用事件里记录的；旧数据没有时可由调用方从控件树原件重新计算。 */
export type SketchResolver = (obs: AnyTrajectoryEvent & { type: "ObservationTaken" }) => number[] | undefined;

export function extractTransitions(events: readonly AnyTrajectoryEvent[], sketchFor?: SketchResolver, opts: { allAttempts?: boolean } = {}): Extraction {
  const sk: SketchResolver = (o) => o.payload.skeleton_sketch ?? sketchFor?.(o);
  const acceptedAttempts = new Set(events.flatMap((e) => (e.type === "SubgoalAccepted" ? [e.payload.subgoal_id] : [])));
  /** 页面图只收通过验收的尝试；playbook 要连贯的完整经过（含失败的尝试），再剪掉绕回去的弯路。 */
  const counts = (sg: string | null) => sg !== null && (opts.allAttempts || acceptedAttempts.has(sg));
  const sensitive = sensitiveValues(events);
  // 多参数任务：输入的文字要记成第几个参数的占位，否则复用时会一律填成第一个值（P1-4）
  const started = events.find((e) => e.type === "RunStarted");
  const params = started && started.type === "RunStarted" ? templateOf(String(started.payload.task_text)).params : [];
  const transitions: Transition[] = [];
  const dropped: Extraction["dropped"] = [];
  let lastObs: ObsEvent | null = null;
  const pending = new Map<string, { req: AnyTrajectoryEvent & { type: "ActionRequested" }; before: ObsEvent | null; allowed: boolean; executedOk: boolean; changed: boolean; durationMs?: number }>();
  let awaiting: string | null = null;

  for (const e of events) {
    if (e.type === "ObservationTaken") {
      if (awaiting) {
        const p = pending.get(awaiting)!;
        pending.delete(awaiting);
        awaiting = null;
        if (p.allowed && p.executedOk && p.changed) {
          const r = toTransition(p.req, p.before, e, sensitive, sk, params);
          if ("reason" in r) dropped.push({ actionEventId: p.req.event_id, reason: r.reason, order: p.req.seq ?? 0, primitive: p.req.payload.primitive });
          else transitions.push({ ...r, order: p.req.seq ?? 0, durationMs: p.durationMs });
        }
      }
      lastObs = e;
    } else if (e.type === "ActionRequested") {
      if (counts(e.subgoal_id)) pending.set(e.event_id, { req: e, before: lastObs, allowed: false, executedOk: false, changed: false });
    } else if (e.type === "GuardDecided" && e.causation_id && pending.has(e.causation_id)) {
      pending.get(e.causation_id)!.allowed = e.payload.verdict === "allow";
    } else if (e.type === "ActionExecuted" && e.causation_id && pending.has(e.causation_id)) {
      const p = pending.get(e.causation_id)!;
      p.executedOk = e.payload.ok;
      p.durationMs = e.payload.duration_ms;
      p.changed = e.payload.screen_changed;
      awaiting = e.causation_id;
    }
  }
  return { transitions, dropped };
}

function toTransition(
  req: AnyTrajectoryEvent & { type: "ActionRequested" },
  before: (AnyTrajectoryEvent & { type: "ObservationTaken" }) | null,
  after: AnyTrajectoryEvent & { type: "ObservationTaken" },
  sensitive: string[],
  sk: SketchResolver,
  params: readonly string[],
): Transition | { reason: string } {
  const p = req.payload;
  if (p.replay?.bundle_id) return { reason: "公共导航由来源包管理" };
  if (p.replay?.id.startsWith("fix.demo.")) return { reason: "示范导航复用只更新原有证据" };
  if (p.primitive === "act.tap" && p.args.category) return { reason: "搜索分类需要实时核对关键词和分类栏" };
  if (!after.payload.fingerprint) return { reason: "页面没有指纹" };
  const crossApp = !before || before.payload.package !== after.payload.package;
  if (crossApp && p.primitive !== "act.launch") return { reason: "跨 app 的转移暂不建模" };
  if (!crossApp && !before!.payload.fingerprint) return { reason: "页面没有指纹" };
  // 前后是同一页面（如清空、输入）：保留为转移，playbook 需要它；页面图不会为同一节点内的动作建边
  const allow = ARG_ALLOW[p.primitive];
  if (!allow) return { reason: `不抽取 ${p.primitive}` };
  const args: Record<string, unknown> = {};
  for (const k of allow) if (p.args[k] !== undefined) args[k] = p.args[k];
  if (p.primitive === "act.input") {
    // 输入的文字对上第几个任务参数就记第几个；对不上仍按第一个参数处理（沿用旧行为）
    const typed = typeof p.args["text"] === "string" ? p.args["text"] : "";
    const at = params.findIndex((v) => v === typed);
    const index = at >= 0 ? at : params.findIndex((v) => v !== "" && typed.includes(v));
    args["text"] = paramToken(index >= 0 ? index : 0, params.length);
  }
  if (p.primitive === "act.swipe") {
    if (p.args.container !== undefined) {
      const { container, containerId, ratio } = p.args;
      const screen = before?.payload.screen;
      if (!screen || !Array.isArray(container) || container.length !== 4 || !container.every(Number.isSafeInteger) ||
          typeof containerId !== "string" || !/^[A-Za-z0-9_.]+:id\/[A-Za-z_][A-Za-z0-9_]*$/.test(containerId) ||
          containsSensitive(containerId, sensitive) || typeof ratio !== "number" || !(ratio > 0 && ratio <= 1)) {
        return { reason: "容器缺少稳定定位证据，不能作为全屏滑动回放" };
      }
      Object.assign(args, { containerId, ratio, layout: layoutOf(screen), region: scrollRegion(container as [number, number, number, number], screen) });
    }
    const direction = swipeDirection(p.args);
    if (!direction) return { reason: "滑动没有方向" };
    // 旧引擎只认 direction，不能让它把局部手势降级为全屏滑动。
    if (args.containerId) args.containerDirection = direction;
    else args.direction = direction;
  }
  let target: Locator | null = null;
  if (p.target) {
    target = {};
    if (p.target.text) target.text = p.target.text;
    if (p.target.content_desc) target.content_desc = p.target.content_desc;
    if (p.target.resource_id) target.resource_id = p.target.resource_id;
    // 只有坐标的点击，若规划方写下的标签就是一个控件名（短、没有标点），按文字定位照样能学：
    // 真机「我」页的「收藏」栏目在元素列表里没有文字/描述，模型只能坐标点，标签就是控件名。
    if (Object.keys(target).length === 0 && p.target.label && CONTROL_NAME.test(p.target.label.trim())) target.text = p.target.label.trim();
    if (Object.keys(target).length === 0) return { reason: "目标只有坐标，没有稳定标识" };
    if (Object.values(target).some((v) => containsSensitive(String(v), sensitive))) return { reason: "目标含本次运行的对象值" };
    // 带数字的文字多是计数或时间（“评论 133”“3天前”），每次都会变，学成边也匹配不上（真机发现）
    if ([target.text, target.content_desc].some((v) => v !== undefined && /\d/.test(v))) return { reason: "目标文字含数字（计数或时间），不稳定" };
  }
  const fromSketch = before ? sk(before) : undefined;
  const toSketch = sk(after);
  return {
    app: after.payload.package,
    fromFingerprint: crossApp ? null : before!.payload.fingerprint,
    fromActivity: before?.payload.activity ?? "",
    ...(fromSketch && !crossApp ? { fromSketch } : {}),
    ...(toSketch ? { toSketch } : {}),
    toFingerprint: after.payload.fingerprint,
    toActivity: after.payload.activity,
    action: { primitive: p.primitive, args, target },
    subgoal: baseId(req.subgoal_id ?? ""),
  };
}

/** 本次运行中的对象值：任务原文中的引号内容、输入过的文字。它们不能进入全局知识（ADR 0005）。 */
export function sensitiveValues(events: readonly AnyTrajectoryEvent[]): string[] {
  const out = new Set<string>();
  for (const e of events) {
    if (e.type === "RunStarted") for (const m of String(e.payload.task_text).matchAll(/[“"「]([^”"」]{2,})[”"」]/g)) out.add(m[1]!);
    if (e.type === "ActionRequested" && e.payload.primitive === "act.input" && typeof e.payload.args["text"] === "string") out.add(e.payload.args["text"]);
  }
  return [...out].filter((v) => v.trim().length >= 2);
}

function containsSensitive(v: string, sensitive: string[]): boolean {
  return sensitive.some((s) => v.includes(s) || (v.length >= 2 && s.includes(v)));
}

// ---------------------------------------------------------------------------
// 生成入库变更
// ---------------------------------------------------------------------------

export function nodeIdFor(app: string, fingerprint: string): string {
  return `n-${createHash("sha256").update(`${app}|${fingerprint}`).digest("hex").slice(0, 12)}`;
}

export function edgeIdFor(app: string, from: string, to: string, action: EdgeAction): string {
  return `e-${createHash("sha256").update(JSON.stringify([app, from, to, action])).digest("hex").slice(0, 12)}`;
}

/**
 * 把抽取出的转移变成一次入库变更：没见过的页面成为新节点（名字取 activity 短名，页面类型留空，
 * 不自动推断——页面类型会放宽或收紧守卫，只能经审核设置）；没见过的转移成为新边；
 * 每条走过的边记一次成功。经 act.launch 到达、且页面图还没有首页时，标为首页。
 */
export function toChange(app: string, graph: PageGraph | undefined, transitions: readonly Transition[], threshold = 0.7, intent?: string): KnowledgeChange {
  const nodes = new Map<string, NonNullable<KnowledgeChange["nodes"]>[number]>();
  const variants: NonNullable<KnowledgeChange["fingerprints"]> = [];
  const updates: NonNullable<KnowledgeChange["nodeUpdates"]> = [];
  /** 本批次内已经确定的“指纹 → 节点”，避免同一指纹重复判断。 */
  const resolved = new Map<string, string>();
  const edges = new Map<string, NonNullable<KnowledgeChange["edges"]>[number]>();
  const outcomes: NonNullable<KnowledgeChange["outcomes"]> = [];
  let hasHome = !!graph?.home();

  const ensureNode = (fp: string, activity: string, sketch: number[] | undefined, home: boolean): string => {
    const known = resolved.get(fp);
    if (known) return known;
    // 1. 页面图里已有：精确命中，或相似（同一类页面的变体，记为该节点的新指纹）
    const m = graph?.match(fp, sketch, activity, threshold);
    if (m) {
      if (m.by === "similar") variants.push({ nodeId: m.node.id, fingerprint: fp, ...(sketch ? { sketch } : {}) });
      // 经 act.launch 到达已知页面、而页面图还没有首页：把它标为首页
      if (home && !hasHome) {
        hasHome = true;
        updates.push({ nodeId: m.node.id, patch: { isHome: true } });
      }
      resolved.set(fp, m.node.id);
      return m.node.id;
    }
    // 2. 本批次新建的节点里有相似的
    if (sketch) {
      for (const n of nodes.values()) {
        if (n.activity !== activity || !n.sketches) continue;
        if (Object.values(n.sketches).some((s) => jaccard(sketch, s) >= threshold)) {
          n.fingerprints.push(fp);
          n.sketches[fp] = sketch;
          resolved.set(fp, n.id);
          return n.id;
        }
      }
    }
    // 3. 新页面
    const id = nodeIdFor(app, fp);
    if (!nodes.has(id) && !graph?.node(id)) {
      const isHome = home && !hasHome;
      if (isHome) hasHome = true;
      nodes.set(id, {
        id,
        name: activity.split(".").at(-1) || activity,
        kind: null,
        fingerprints: [fp],
        deepLink: null,
        isHome,
        lastVerifiedVersion: null,
        activity,
        ...(sketch ? { sketches: { [fp]: sketch } } : {}),
      });
    }
    resolved.set(fp, id);
    return id;
  };

  for (const t of transitions) {
    if (t.app !== app) continue;
    const to = ensureNode(t.toFingerprint, t.toActivity, t.toSketch, t.action.primitive === "act.launch");
    if (t.fromFingerprint === null) continue;
    const from = ensureNode(t.fromFingerprint, t.fromActivity, t.fromSketch, false);
    if (from === to) continue; // 同一类页面的不同状态之间的转移，不成为边
    const id = edgeIdFor(app, from, to, t.action);
    if (!graph?.edge(id) && !edges.has(id)) edges.set(id, { id, from, to, action: t.action });
    outcomes.push({ edgeId: id, success: true, durationMs: t.durationMs, ...(intent !== undefined ? { intent } : {}) });
  }
  return { app, nodes: [...nodes.values()], fingerprints: variants, nodeUpdates: updates, edges: [...edges.values()], outcomes };
}

export function provenanceFor(j: Judgment): Provenance {
  // 有人工示范的运行，成功靠的是人：写入的知识来源一律标为人工示范（19.3）；只处理过环境关口的仍算探索
  return { source: j.assistance.knowledge > 0 || j.fromDemonstration ? "demonstration" : "exploration", runId: j.runId, judged: j.model?.pass ? "dual_judge" : "none" };
}

// ---------------------------------------------------------------------------
// playbook：把通过裁判的运行抽成“这一类任务怎么做”
// ---------------------------------------------------------------------------

/** 指纹 → 页面节点（入库后的页面图）。 */
export type NodeResolver = (app: string, fingerprint: string, sketch: number[] | undefined, activity: string) => string | null;

/**
 * 从一次运行抽 playbook：模板来自任务描述（引号中的对象值换成参数），步骤是 app 内按顺序执行的动作，剪掉绕回去的弯路。
 * 步骤截止到第一个学不成的动作（只有坐标、含对象值、带计数等）：照经验做完前面的步骤后交给模型。
 */
export function toPlaybook(app: string, events: readonly AnyTrajectoryEvent[], ex: Extraction, resolve: NodeResolver): Omit<Playbook, "outcomes" | "invalid"> | { reason: string } {
  const started = events.find((e) => e.type === "RunStarted");
  if (!started || started.type !== "RunStarted") return { reason: "没有任务描述" };
  const { template, params } = templateOf(String(started.payload.task_text));
  // 截止到第一个学不成的动作（只有坐标、含对象值、带计数等）：前面的步骤照经验做，从这里开始交给模型
  // 跨 app 的转移、启动 app（如启动时落在没有指纹的开屏页）是 playbook 的起点，不算学不成的步骤（真机发现）
  const firstGap = Math.min(...ex.dropped.filter((d) => d.reason !== "跨 app 的转移暂不建模" && d.primitive !== "act.launch").map((d) => d.order ?? 0), Infinity);
  // 按顺序走一遍：绕了一圈回到之前到过的页面，就把这一圈剪掉（去掉走弯路的步骤）
  let steps: PlaybookStep[] = [];
  let nodes: string[] = [];
  for (const t of ex.transitions) {
    if (t.app !== app) continue;
    if ((t.order ?? 0) > firstGap) break;
    // 弯路上的页面可能不在页面图里（页面图只收通过验收的尝试）：先用指纹占位，剪完弯路后再检查
    const to = resolve(app, t.toFingerprint, t.toSketch, t.toActivity) ?? `?${t.toFingerprint}`;
    if (t.fromFingerprint === null) {
      // 从别的 app 启动进来：从这里重新开始
      steps = [];
      nodes = [to];
      continue;
    }
    const from = resolve(app, t.fromFingerprint, t.fromSketch, t.fromActivity) ?? `?${t.fromFingerprint}`;
    if (nodes.length === 0) nodes = [from];
    if (from !== nodes.at(-1)) return { reason: "步骤不连贯（中间有没记下的页面变化）" };
    if (isParamToken(t.action.args["text"]) && params.length === 0) return { reason: "输入的文字没有对应的任务参数" };
    const back = to !== from ? nodes.lastIndexOf(to) : -1;
    if (back >= 0) {
      steps = steps.slice(0, back);
      nodes = nodes.slice(0, back + 1);
      continue;
    }
    steps.push({ from, action: t.action, to });
    nodes.push(to);
  }
  if (steps.length === 0) return { reason: "app 内没有步骤" };
  if (steps.some((s) => s.from.startsWith("?") || s.to.startsWith("?"))) return { reason: "有页面匹配不到页面图节点" };
  return { id: playbookIdFor(app, template, steps), app, template, steps };
}

// ---------------------------------------------------------------------------
// 负向标注（D-13）：哪一步对这类任务是弯路
// ---------------------------------------------------------------------------

/**
 * 找出这次运行里走错的那几下：按顺序走一遍，走出去又绕回之前到过的页面时，这一圈的第一步就是弯路的起点。
 * 返回这些转移本身（它们是真实发生过的转移，只是对这类任务不对）。
 */
export function wrongTurns(app: string, ex: Extraction, resolve: NodeResolver): Transition[] {
  const out: Transition[] = [];
  let nodes: string[] = [];
  let taken: Transition[] = [];
  for (const t of ex.transitions) {
    if (t.app !== app) continue;
    const to = resolve(app, t.toFingerprint, t.toSketch, t.toActivity) ?? `?${t.toFingerprint}`;
    if (t.fromFingerprint === null) {
      nodes = [to];
      taken = [];
      continue;
    }
    const from = resolve(app, t.fromFingerprint, t.fromSketch, t.fromActivity) ?? `?${t.fromFingerprint}`;
    if (nodes.length === 0) nodes = [from];
    if (from !== nodes.at(-1)) {
      // 中间有没记下的页面变化（如导航回退）：从这里重新开始
      nodes = [from];
      taken = [];
    }
    const back = to !== from ? nodes.lastIndexOf(to) : -1;
    if (back >= 0) {
      const first = taken[back];
      if (first) out.push(first);
      nodes = nodes.slice(0, back + 1);
      taken = taken.slice(0, back);
      continue;
    }
    taken.push(t);
    nodes.push(to);
  }
  return out;
}

/** 负向标注的意图：任务模板（同一类任务共用）。 */
export function intentOf(events: readonly AnyTrajectoryEvent[]): string | null {
  const started = events.find((e) => e.type === "RunStarted");
  return started && started.type === "RunStarted" ? templateOf(String(started.payload.task_text)).template : null;
}
