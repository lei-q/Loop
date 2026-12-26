import type { PrimitiveGateway } from "../governance/gateway.ts";
import { toGuardDecidedPayload, type GuardContext, type GuardInput } from "../governance/guard.ts";
import type { Observation, Observer, PlannedAction, Planner, ScreenElement, TaskSpec } from "./loop.ts";
import { recordObservation } from "./observation-record.ts";
import { actionOutcome, type RunRecorder } from "./run.ts";
import { templateOf } from "../knowledge/playbook.ts";
import { isCaptureScreen } from "../shared/screen-privacy.ts";
import { replaySwipe } from "./scroll.ts";

const XHS = "com.xingin.xhs";
const DOUYIN = "com.ss.android.ugc.aweme";

/** 只从目标应用、用户原话和内置模板产生导航参数。任意模型文字不能变成 URI。 */
export function searchDestination(task: TaskSpec): Record<string, string> | null {
  const app = task.targetApp;
  const text = task.taskText;
  if (!task.executeTask || task.readOnly || task.trigger !== "user" || task.demonstrationRunId || task.subgoals[0]?.launchOnly) return null;
  if (/(输入|键入|打字|搜索框|不要搜|不搜|别搜|禁止|不要点击|手动|只打开|不操作)/.test(text)) return null;
  const match = /(?:搜索|搜一下|搜|查找)\s*[「“"]([^」”"]+)[」”"]/.exec(text);
  if (!match || templateOf(text).params.length !== 1) return null;
  if (app === XHS) return { package: app, destination: "search" };
  if (app !== DOUYIN) return null;
  const keyword = match[1]!;
  if (!keyword.trim() || [...keyword].length > 100 || /[\x00-\x1f\x7f]/.test(keyword)) return null;
  // 避免把“搜索猫咪视频”里的视频误作必须选中的分类。
  const suffix = text.slice((match.index ?? 0) + match[0].length);
  const category = /^(?:[，,。\s]|再|然后|并)*(?:切换到|选择|点击)(综合|视频|直播|用户)(?:分类|选项卡|页签|栏)?(?:[，,。\s]|$)/.exec(suffix)?.[1];
  return { package: app, destination: "search_results", keyword, ...(category ? { category } : {}) };
}

const CATEGORIES = new Set(["综合", "视频", "直播", "用户"]);

/** 抖音结果页可能在分类栏下另有同名内容筛选。只认搜索框下方的第一排分类文字。 */
function searchTabs(o: Observation, keyword: unknown, purpose: "navigation" | "read_cards" = "navigation"): ScreenElement[] {
  if (o.package !== DOUYIN || (o.inputFocused && purpose === "navigation") || o.popup || o.popupDismiss || o.screenOnly || isCaptureScreen(o) ||
      typeof keyword !== "string" || !keyword.trim()) return [];
  const elements = o.elements ?? [];
  const height = o.screen?.height;
  const fields = elements.filter(e => e.editable && e.enabled !== false && e.text === keyword &&
    (!height || e.bounds[1] < height / 5));
  if (fields.length !== 1) return [];
  const tabs = elements.filter(e => !e.labelFromChildren && !e.editable && e.enabled !== false && !e.checked &&
    CATEGORIES.has(e.text) && (!e.desc || e.desc === e.text) && e.bounds[1] >= fields[0]!.bounds[3] &&
    (!height || e.bounds[3] <= height / 4));
  const top = Math.min(...tabs.map(e => e.bounds[1]));
  const first = tabs.find(e => e.bounds[1] === top);
  if (!first) return [];
  const row = tabs.filter(e => e.bounds[1] < first.bounds[3]);
  if (row.length < 2 || new Set(row.map(e => e.text)).size !== row.length || row.filter(e => e.selected).length > 1) return [];
  return row;
}

/** 部分抖音版本展示结果时仍保留搜索框焦点。只用于核对视频清单所属分类。 */
export function videoResultTab(o: Observation, query: string): string | undefined {
  if (o.rankedScreen?.kind !== "视频" || !o.activity?.endsWith(".SearchResultActivity") || !o.screen || !o.fingerprint) return;
  if (o.inputFocused && o.composerText !== query) return;
  return searchTabs(o, query, "read_cards").find(tab => tab.selected)?.text;
}

export function searchLanding(args: Record<string, unknown>, o: Observation): boolean {
  if (o.package !== args["package"] || o.popup || o.popupDismiss || o.screenOnly || isCaptureScreen(o)) return false;
  if (args["destination"] === "search") {
    return o.package === XHS && o.inputFocused && !!o.activity?.endsWith(".GlobalSearchActivity");
  }
  if (args["destination"] !== "search_results") return false;
  const row = searchTabs(o, args["keyword"]);
  return !!row.length && (!args["category"] || row.some(e => e.selected && e.text === args["category"]));
}

export function categoryTarget(obs: Observation, keyword: unknown, category: unknown): PlannedAction["target"] {
  if (!obs.activity?.endsWith(".SearchResultActivity") || !obs.fingerprint || !obs.screen) return null;
  const row = searchTabs(obs, keyword);
  const tab = row.find(e => e.text === category);
  if (!tab || tab.selected || !row.some(e => e.selected) || tab.checked !== undefined || tab.bounds[0] < 0 ||
      tab.bounds[2] > obs.screen.width) return null;
  return { text: tab.text, bounds: tab.bounds };
}

/** 直达和分类选择各至多一次，分别核对落点。已在目标结果页时省去直达。 */
export function withSearchRoute(inner: Planner, args: Record<string, string>): Planner {
  const { category, ...destination } = args;
  let phase: "start" | "landing" | "category" | "finished" = "start";
  return {
    async next(view) {
      const o = view.observation;
      const prior = phase;
      phase = "finished";
      if (prior === "finished") return inner.next(view);
      if (prior === "category") {
        if (searchLanding(args, o)) return inner.next(view);
        return inner.next({ ...view, feedback: "未核实顶部分类选中状态，请先核对页面，避免重复点击" });
      }
      if (prior === "landing" && !view.lastExecution?.ok) return inner.next(view);
      if (!searchLanding(destination, o)) {
        if (o.package === DOUYIN && o.elements?.some(e => e.editable && e.text === destination.keyword)) return inner.next(view);
        if (prior === "start" && o.package === args["package"] && o.fingerprint && !o.inputFocused &&
            !o.popup && !o.popupDismiss && !o.screenOnly && !isCaptureScreen(o)) {
          phase = "landing";
          return { kind: "act", action: { primitive: "act.deeplink", channel: "L0", args: destination, target: null, targetKey: null, inverse: null } };
        }
        return inner.next(view);
      }
      const target = category && categoryTarget(o, args.keyword, category);
      if (!target) return inner.next(view);
      phase = "category";
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: { keyword: args.keyword, category }, target, targetKey: null, inverse: null } };
    },
  };
}

/** 导航知识端口（知识上下文提供）：某个页面能否直达、从首页怎么走过去。 */
export interface NavigationKnowledge {
  deepLinkFor(fingerprint: string): string | null;
  /** 从 app 首页走到该页面的动作序列；不知道时为 null。 */
  pathFromHome(fingerprint: string): PlannedAction[] | null;
}

export interface NavigationDeps {
  gateway: PrimitiveGateway;
  observer: Observer;
  knowledge: NavigationKnowledge;
  /** 第 1 级最多按几次返回键（19.1 中的 k）。 */
  maxBack?: number;
  /**
   * 判断是否已到达目标页面；不提供时按指纹严格相等判断。
   * 有知识时应按“是否是同一个页面图节点”判断，因为同一页面的不同状态指纹不同。
   */
  isAt?: (obs: Observation) => boolean;
}

export interface NavigationResult {
  ok: boolean;
  /** 成功时用到的级别；全部失败时为 null。 */
  level: 1 | 2 | 3 | 4 | null;
  observation: Observation;
}

/**
 * 导航回退（19.1）：把界面带回目标页面，由轻到重四级，每级失败自动升到下一级：
 * 1. 按返回键，每按一次用页面指纹确认，最多 k 次；
 * 2. 用 deep link 直达；
 * 3. 清任务栈回到 app 首页，再按页面图的路径走过去；
 * 4. 强制停止 app 后重启，再走第 3 级（未保存的输入会丢失）。
 * 每个动作都经原语网关执行；每级的结果记为 NavigationFallback。
 */
export async function navigateTo(deps: NavigationDeps, rec: RunRecorder, target: string, app: string): Promise<NavigationResult> {
  const k = deps.maxBack ?? 3;
  const at = deps.isAt ?? ((o: Observation) => o.fingerprint === target);
  let obs = await observe(deps, rec);
  if (at(obs)) return { ok: true, level: null, observation: obs };

  const tryLevel = async (level: 1 | 2 | 3 | 4, body: () => Promise<boolean>): Promise<boolean> => {
    if (rec.run.outcomeUnknown) return false;
    const reached = await body();
    if (rec.run.outcomeUnknown) return false;
    obs = await observe(deps, rec);
    const ok = reached && at(obs);
    rec.record({ type: "NavigationFallback", source: "execution", causation_id: null, subgoal_id: null, payload: { level, target_node_id: target, ok } });
    return ok;
  };

  // 第 1 级：返回键
  if (
    await tryLevel(1, async () => {
      for (let i = 0; i < k; i++) {
        if (!(await perform(deps, rec, { primitive: "act.back", channel: "L0", args: {}, target: null, targetKey: null, inverse: null }))) return false;
        obs = await observe(deps, rec);
        if (at(obs)) return true;
      }
      return false;
    })
  ) return { ok: true, level: 1, observation: obs };

  // 第 2 级：deep link 直达
  const uri = deps.knowledge.deepLinkFor(target);
  if (uri && (await tryLevel(2, () => perform(deps, rec, { primitive: "act.deeplink", channel: "L0", args: { uri, package: app }, target: null, targetKey: null, inverse: null })))) {
    return { ok: true, level: 2, observation: obs };
  }

  // 第 3 级：回首页，按路径走过去
  const path = deps.knowledge.pathFromHome(target);
  const viaHome = async (): Promise<boolean> => {
    if (!path) return false;
    if (!(await perform(deps, rec, { primitive: "act.launch", channel: "L0", args: { package: app, clear_task: true }, target: null, targetKey: null, inverse: null }))) return false;
    for (const step of path) if (!(await perform(deps, rec, step))) return false;
    return true;
  };
  if (path && (await tryLevel(3, viaHome))) return { ok: true, level: 3, observation: obs };

  // 第 4 级：强制停止后重启，再走第 3 级
  if (
    path &&
    (await tryLevel(4, async () => {
      if (!(await perform(deps, rec, { primitive: "act.force_stop", channel: "L0", args: { package: app }, target: null, targetKey: null, inverse: null }))) return false;
      return viaHome();
    }))
  ) return { ok: true, level: 4, observation: obs };

  return { ok: false, level: null, observation: obs };
}

async function observe(deps: NavigationDeps, rec: RunRecorder): Promise<Observation> {
  const o = await deps.observer.observe();
  recordObservation(rec, o, null);
  return o;
}

/** 经原语网关执行一个导航动作；返回是否放行且执行成功。 */
async function perform(deps: NavigationDeps, rec: RunRecorder, a: PlannedAction): Promise<boolean> {
  const o = await deps.observer.observe();
  if (a.primitive === "act.swipe" && (a.args.direction !== undefined || a.args.containerDirection !== undefined)) {
    const args = replaySwipe(a.args, o);
    if (!args) return false;
    a = { ...a, args };
  }
  const req = rec.record({
    type: "ActionRequested",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: { primitive: a.primitive, channel: a.channel, args: a.args, target: a.target, via_skill: null, inverse: null },
  });
  const input: GuardInput = {
    primitive: a.primitive,
    channel: a.channel,
    args: a.args,
    target: a.target,
    app: o.package,
    activity: o.activity,
    pageTexts: o.texts,
    pageKind: o.pageKind,
    inputFocused: o.inputFocused,
    targetKey: a.targetKey,
  };
  const ctx: GuardContext = {
    mode: rec.run.mode,
    stopAtCommit: rec.run.trigger === "revalidation",
    autonomy: null,
    hasInverse: false,
    subgoalRequiresSocial: false,
    socialQuotaRemaining: 0,
    confirmed: null,
  };
  const auth = await deps.gateway.authorize(input, ctx, null);
  rec.record({ type: "GuardDecided", source: "governance", causation_id: req.event_id, subgoal_id: null, payload: toGuardDecidedPayload(auth.decision) });
  if (!auth.ticket) return false;
  const started = Date.now();
  const r = await deps.gateway.execute(auth.ticket, req.event_id);
  rec.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: null,
    payload: actionOutcome(r, r.ok, Date.now() - started) });
  return r.ok;
}
