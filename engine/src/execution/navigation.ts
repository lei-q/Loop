import type { PrimitiveGateway } from "../governance/gateway.ts";
import { toGuardDecidedPayload, type GuardContext, type GuardInput } from "../governance/guard.ts";
import type { Observation, Observer, PlannedAction } from "./loop.ts";
import { recordObservation } from "./observation-record.ts";
import type { RunRecorder } from "./run.ts";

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
    const reached = await body();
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
  if (uri && (await tryLevel(2, () => perform(deps, rec, { primitive: "act.deeplink", channel: "L0", args: { uri }, target: null, targetKey: null, inverse: null })))) {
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
  const r = await deps.gateway.execute(auth.ticket);
  rec.record({ type: "ActionExecuted", source: "execution", causation_id: req.event_id, subgoal_id: null, payload: { ok: r.ok, error: r.error, screen_changed: true, duration_ms: 0 } });
  return r.ok;
}
