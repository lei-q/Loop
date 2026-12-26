import { canonicalJson } from "./cloud-contract.ts";
import { inconclusive } from "../trajectory/learning-evidence.ts";
import type { Observation, Planner, PlannerView, TaskSpec } from "../execution/loop.ts";
import { pageFeatures } from "../execution/page-features.ts";
import { profileSearchMismatch } from "../execution/search-tap.ts";
import { SkillPlanner } from "../execution/skill-planner.ts";
import { navigationIntent } from "../evolution/navigation-skills.ts";
import { demonstratedSearches, recordDemonstrationTrial } from "../evolution/demonstrated-search.ts";
import { templateOf } from "../knowledge/playbook.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import type { AnyTrajectoryEvent, Payloads } from "../trajectory/events.ts";
import type { GraphSnapshot } from "../knowledge/page-graph.ts";
import { featureHints } from "../knowledge/page-profile.ts";
import type { PageFeatures } from "../shared/page-features.ts";
import { eligibleSkills, type SkillTrial } from "./skill-trial.ts";
import type { NavigationPage } from "./navigation-sample.ts";

function matchesPage(obs: Observation, expected: NavigationPage): boolean {
  return !!obs.raw?.treeXml && matchesFeatures(obs.fingerprint, pageFeatures(obs), expected);
}

function matchesFeatures(fingerprint: string | null, features: PageFeatures | undefined, expected: NavigationPage) {
  return !!features && "page-" + fingerprint === expected.skeleton &&
    features.layout === expected.layout && features.input === expected.input &&
    expected.anchors.every(a => features.anchors.includes(a)) &&
    expected.containers.every(c => features.containers.includes(c));
}

/** 一条入口由实际控件和落点共同确定。同一入口跨包重复出现时只保留优先级最高的证据。 */
export function chooseSearchEntry(trials: readonly SkillTrial[], view: PlannerView, now: number): SkillTrial | null {
  const obs = view.observation;
  if (profileSearchMismatch(obs, view.task.taskText)) return null;
  const elements = obs.elements?.filter((e) => e.text === "搜索" || e.desc === "搜索") ?? [];
  const el = elements[0];
  if (
    elements.length !== 1 ||
    !el?.clickable ||
    el.enabled === false ||
    el.checked !== undefined ||
    el.editable ||
    el.labelFromChildren ||
    (el.text && el.text !== "搜索") ||
    (el.desc && el.desc !== "搜索")
  )
    return null;
  const priority = (t: SkillTrial) => (t.local ? (t.exploration ? 2 : 3) : t.ready ? 1 : 0);
  const routes = new Map<string, SkillTrial>();
  for (const trial of trials) {
    const nav = trial.navigation;
    if (
      !nav ||
      trial.expires <= now ||
      trial.playbook.app !== obs.package ||
      (trial.local && !trial.ready) ||
      view.task.appEnvironment?.version !== nav.version ||
      view.task.appEnvironment.locale.split(/[-_]/)[0] !== nav.language ||
      !matchesPage(obs, nav.from) ||
      (nav.label === "desc" ? el.desc : el.text) !== "搜索"
    )
      continue;
    const key = canonicalJson(nav.to);
    const existing = routes.get(key);
    if (!existing || priority(trial) > priority(existing)) routes.set(key, trial);
  }
  const matches = [...routes.values()].sort((a, b) => priority(b) - priority(a));
  if (matches.length < 2) return matches[0] ?? null;
  const highest = Math.max(...matches.map(priority));
  const winners = matches.filter((t) => priority(t) === highest);
  const chosen = winners.length === 1 ? winners[0]! : null;
  view.recordConflict?.({
    from: matches[0]!.navigation!.from.skeleton,
    selected: chosen?.skill.id ?? null,
    routes: matches
      .slice(0, 16)
      .map((t) => ({
        source: t.exploration ? "exploration" : t.local ? "demonstration" : t.ready ? "verified" : "candidate",
        id: t.skill.id,
        version: t.bundleId,
        to: t.navigation!.to.skeleton,
      })),
  });
  return chosen;
}

/** 当前任务最多使用一次示范或签名包的只读入口。所有运行时参数仍由本机提供。 */
export function firstUsePlanner(store: KnowledgeStore, dataDir: string, hostVersion: string, task: TaskSpec, inner: Planner): Planner | null {
  if (task.origin !== "chat" || !task.targetApp || !task.appEnvironment || task.demonstrationRunId || task.subgoals[0]?.launchOnly ||
      navigationIntent(templateOf(task.taskText).template) !== "搜索") return null;
  const eligible = (state: "candidate" | "promoted") => eligibleSkills(store, dataDir, hostVersion, state, Date.now(), task.appEnvironment)
    .filter(t => t.navigation && t.playbook.app === task.targetApp);
  const demos = demonstratedSearches(dataDir, task.targetApp, task.appEnvironment, Date.now()).filter(t => t.ready);
  const trials = [...demos, ...eligible("promoted").reverse(), ...eligible("candidate").reverse()];
  if (!trials.length) return null;
  const model: Planner = {
    next(view) {
      const obs = view.observation;
      if (obs.package !== task.targetApp || !obs.raw?.treeXml) return inner.next(view);
      const features = pageFeatures(obs);
      if (!features) return inner.next(view);
      const pages = trials.filter(t => !t.local && t.expires > Date.now()).flatMap(t => [t.navigation!.from, t.navigation!.to])
        .filter(page => matchesFeatures(obs.fingerprint, features, page));
      if (!pages.length) return inner.next(view);
      // 同页多条路径只提示共同特征，仍走 Planner 的控件树授权门。
      const sets = pages.map(featureHints);
      const common = sets[0]!.filter(h => sets.every(lines => lines.includes(h)));
      const local = view.hints ?? [];
      const extra = common.filter(h => !local.includes(h)).map(h => "公共页面参考 · " + h);
      return inner.next({ ...view, hints: [...local,...extra].slice(0,8).map(h=>h.slice(0,160)) });
    },
  };
  let attempted = false;
  let active: SkillTrial | undefined;
  return {
    async next(view) {
      const obs = view.observation;
      if (active) {
        const trial = active;
        active = undefined;
        const nav = trial.navigation!;
        if (obs.package !== task.targetApp || !matchesPage(obs, nav.to) || (trial.local && !obs.inputFocused) || !view.lastExecution?.ok ||
            !view.lastExecution.screenChanged || view.lastDecision?.verdict !== "allow" || view.lastDecision.riskTier !== "R0") {
          const reason = "搜索入口未到达预期页面，按当前画面继续";
          view.recordDeviation?.({ kind: "skill", id: trial.skill.id, version: trial.bundleId,
            ...(trial.local ? {} : { bundle_id: trial.bundleId }), step: 1, total: 1, from: nav.from.skeleton, to: nav.to.skeleton }, reason, !!view.lastExecution?.ok && !matchesPage(obs, nav.to));
          return inner.next({ ...view, feedback: reason });
        }
      }
      if (attempted) return model.next(view);
      attempted = true;
      if (obs.package !== task.targetApp || obs.inputFocused || obs.composerText || obs.popup || obs.popupDismiss || obs.screenOnly) return model.next(view);
      const trial = chooseSearchEntry(trials,view,Date.now());
      if (!trial) return model.next(view);
      active = trial;
      const planner = new SkillPlanner({ skill: trial.skill, inner, pages: {
        lookup: (app, fingerprint) => app === obs.package && fingerprint === obs.fingerprint
          ? { nodeId: trial.navigation!.from.skeleton, name: "当前页面", kind: null, matchedBy: "exact" } : null,
      } });
      return planner.next(view);
    },
  };
}

/** 成功必须有实际派发、前后两帧和独立任务核验。按包保存，撤回包时一起停止召回。 */
export function recordFirstUse(store: KnowledgeStore, dataDir: string, hostVersion: string, events: readonly AnyTrajectoryEvent[], now: number): void {
  const start = events.find(e => e.type === "RunStarted");
  const end = events.find(e => e.type === "RunFinished");
  if (!start || start.payload.origin !== "chat" || !end || inconclusive(events)) return;
  const action = events.find(e => e.type === "ActionRequested" && (e.payload.replay?.bundle_id || e.payload.replay?.id.startsWith("fix.demo.")));
  if (!action || action.type !== "ActionRequested") return;
  const ref = action.payload.replay!;
  const trial = !ref.bundle_id && start.payload.target_app && start.payload.app_environment
    ? demonstratedSearches(dataDir, start.payload.target_app, start.payload.app_environment, now)
      .find(t => t.ready && t.skill.id === ref.id && t.skill.version === ref.version)
    : (["candidate", "promoted"] as const)
    .flatMap(state => eligibleSkills(store, dataDir, hostVersion, state, now, start.payload.app_environment))
    .find(t => t.navigation && t.skill.id === ref.id && t.bundleId === ref.bundle_id && t.playbook.app === start.payload.target_app);
  if (!trial?.navigation) return;
  const i = events.indexOf(action);
  const before = events.slice(0, i).reverse().find(e => e.type === "ObservationTaken");
  const guard = events[i + 1], receipt = events[i + 2], after = events[i + 3];
  if (receipt?.type !== "ActionExecuted" || receipt.payload.outcome_unknown || receipt.causation_id !== action.event_id ||
      guard?.type !== "GuardDecided" || guard.causation_id !== action.event_id || guard.payload.verdict !== "allow" ||
      guard.payload.uncertain || guard.payload.risk_tier !== "R0" || receipt.payload.gate_id || !start.run_id ||
      events.some(e => e.type === "TakeoverStarted" || e.type === "AssistanceRequested" || e.type === "RunInterrupted")) return;
  const nav = trial.navigation;
  const step = trial.playbook.steps[0]!;
  if (action.payload.primitive !== step.action.primitive || action.payload.target?.text !== step.action.target?.text ||
      action.payload.target?.content_desc !== step.action.target?.content_desc || !before?.payload.screen_visible ||
      before.payload.package !== trial.playbook.app || !matchesFeatures(before.payload.fingerprint, before.payload.features, nav.from)) return;
  const reached = receipt.payload.ok && receipt.payload.screen_changed && after?.type === "ObservationTaken" &&
    after.payload.screen_visible && after.payload.package === trial.playbook.app &&
    matchesFeatures(after.payload.fingerprint, after.payload.features, nav.to) &&
    !events.some(e => e.type === "LeakDetected" || (e.type === "Escalated" && e.payload.replay?.id === ref.id));
  // 后续输入、网络或裁判失败不能当作入口失效。
  if (reached && (end.payload.outcome !== "success" || end.payload.verification !== "passed")) return;
  if (trial.local) {
    recordDemonstrationTrial(dataDir, ref.id, start.run_id, reached, now);
    return;
  }
  function node(frame: Payloads["ObservationTaken"], id: string, search: boolean) {
    return { id, name: search ? "搜索页" : "搜索入口", kind: search ? "search" as const : null,
      fingerprints: [frame.fingerprint!], activity: frame.activity, lastVerifiedVersion: nav.version,
      deepLink: null, isHome: false, invalid: false, annotations: [] };
  }
  const graph: GraphSnapshot | undefined = reached ? {
    app: trial.playbook.app,
    nodes: [node(before.payload, step.from, false), node(after.payload, step.to, true)],
    edges: [{ ...step, id: ref.id, invalid: false, negatives: [], lastVerifiedVersion: nav.version,
      outcomes: [{ at: now, runId: start.run_id, success: true, appVersion: nav.version, durationMs: receipt.payload.duration_ms }] }],
  } : undefined;
  store.recordBuiltinTrial(ref.id, trial.bundleId, trial.playbook.id, start.run_id, reached, now, graph);
}
