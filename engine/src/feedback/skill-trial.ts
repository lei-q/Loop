import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Planner, Step } from "../execution/loop.ts";
import { SkillPlanner, type SkillForRun } from "../execution/skill-planner.ts";
import type { Playbook } from "../knowledge/playbook.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import type { SkillContent } from "../skills/content.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { checkBundleSafety, verifyBuiltinBundle, type BuiltinBundle } from "./builtin-bundle.ts";
import { appHashOf, canonicalJson } from "./cloud-contract.ts";
import { NAV_LABELS } from "./cloud-profile.ts";
import type { NavigationSample } from "./navigation-sample.ts";
import type { AppEnvironment } from "../shared/page-features.ts";

export interface SkillTrial {
  navigation?: NavigationSample;
  local?: boolean;
  ready?: boolean;
  verifiedApp?: string;
  skill: SkillForRun;
  playbook: Playbook;
  bundleId: string;
  expires: number;
}

/** 只接受固定导航子集。拒绝坐标、参数、自由标签和额外字段。 */
function shape(primitive: string, text?: string) {
  if (primitive === "act.back" && !text) return { primitive };
  if (primitive === "act.tap" && text && NAV_LABELS.has(text)) return { primitive, target: { text } };
  return null;
}

/** 对照每条签名样本的请求、执行结果和应用逐步重放，不能只相信最后的 success。 */
function replay(raw: unknown, appHash: string, content: SkillContent): boolean {
  const f = raw as { appHash: string; expected: { outcome: string }; events: AnyTrajectoryEvent[] };
  if (f.appHash !== appHash || f.expected?.outcome !== "success" || !Array.isArray(f.events)) return false;
  const end = f.events.at(-1);
  if (f.events[0]?.type !== "RunStarted" || end?.type !== "RunFinished" || end.payload.outcome !== "success") return false;
  let seen = false,
    pending = false,
    index = 0;
  for (const e of f.events.slice(1, -1)) {
    switch (e.type) {
      case "ObservationTaken":
        if (e.payload.package !== appHash) return false;
        seen = true;
        break;
      case "ActionRequested": {
        const action = shape(e.payload.primitive, e.payload.target?.text);
        if (!seen || pending || !action || index >= content.steps.length || canonicalJson(action) !== canonicalJson(content.steps[index]))
          return false;
        pending = true;
        break;
      }
      case "ActionExecuted":
        if (!pending || !e.payload.ok || !e.payload.screen_changed) return false;
        pending = false;
        index++;
        break;
      case "ModelCalled":
        break;
      default:
        return false;
    }
  }
  return !pending && index === content.steps.length;
}

function matches(pb: Playbook, content: SkillContent, store: KnowledgeStore) {
  const graph = store.graph(pb.app);
  if (!graph || pb.invalid || !pb.template.trim() || pb.steps.length !== content.steps.length || pb.template.includes("{参数"))
    return false;
  return pb.steps.every(({ from, to, action }, i) => {
    if (from === to || (i > 0 && pb.steps[i - 1]!.to !== from) || Object.keys(action.args).length) return false;
    for (const id of [from, to]) {
      const n = graph.node(id);
      if (!n || n.invalid || !n.fingerprints.length || (n.kind !== null && n.kind !== "search")) return false;
    }
    const target = action.target;
    if (target?.content_desc || target?.resource_id) return false;
    const expected = shape(action.primitive, target?.text);
    return expected !== null && canonicalJson(expected) === canonicalJson(content.steps[i]);
  });
}

/** 每次召回重新验签。旧包要求本地唯一流程，新入口要求版本、语言、布局和页面结构完全匹配。 */
export function eligibleSkills(
  store: KnowledgeStore,
  dataDir: string,
  clientVersion: string,
  state: "candidate" | "promoted",
  now = Date.now(),
  environment?: AppEnvironment,
): SkillTrial[] {
  const out: SkillTrial[] = [];
  const candidates = store.listBuiltinCandidates({ state }).filter((c) => c.kind === "skill");
  if (!candidates.length) return out;
  let app: string, publicKeys: Record<string, string>;
  try {
    app = JSON.parse(readFileSync(join(dataDir, "scope.json"), "utf8")).app;
    publicKeys = JSON.parse(readFileSync(join(dataDir, "cloud", "keys.json"), "utf8"));
    if (typeof app !== "string" || !app) return out;
  } catch {
    return out;
  }
  const hash = appHashOf(app);
  const verified = new Map<string, BuiltinBundle>();
  const local = store.allPlaybooks().filter((p) => p.app === app && !p.invalid);
  for (const c of candidates) {
    try {
      const trial = c.validation;
      if (state === "promoted" && !trial?.passed) continue;
      if (state === "candidate" && trial && (trial.failures >= 3 || now - trial.at < 86_400_000)) continue;
      let b = verified.get(c.bundleId);
      if (!b) {
        b = store.signedBundle(c.bundleId) as BuiltinBundle;
        if (
          !b ||
          b.bundleId !== c.bundleId ||
          !verifyBuiltinBundle(b, { now, clientVersion, engineMajor: Number(clientVersion.split(".")[0]), publicKeys }).ok ||
          !checkBundleSafety(b).ok
        )
          continue;
        verified.set(c.bundleId, b);
      }
      const signed = b.candidates.filter((x) => x.id === c.id);
      if (
        signed.length !== 1 ||
        signed[0]!.kind !== "skill" ||
        signed[0]!.rollbackId !== c.rollbackId ||
        canonicalJson(c.payload) !== canonicalJson(signed[0]!.payload)
      )
        continue;
      const content = c.payload as SkillContent;
      if (
        !/^cloud\.flow\.[a-f0-9]{12}$/.test(c.id) ||
        (content.app !== null && content.app !== app) ||
        !content.steps.length ||
        content.steps.length > 12
      )
        continue;
      const fixtures = b.fixtures.filter((f) => (f as { candidateId?: string })?.candidateId === c.id);
      if (fixtures.length < 2 || !fixtures.every((f) => replay(f, hash, content))) continue;
      const navigation = signed[0]!.navigation;
      if (navigation) {
        if (environment?.version !== navigation.version || environment.locale.split(/[-_]/)[0] !== navigation.language ||
            (b.compatibility.apps && !b.compatibility.apps.includes(app))) continue;
        const from = navigation.from.skeleton;
        const to = navigation.to.skeleton;
        const target = navigation.label === "text" ? { text: "搜索" } : { content_desc: "搜索" };
        const step = { from, to, primitive: "act.tap", target };
        const playbook: Playbook = { app, id: c.id, template: "进入搜索页", invalid: false, outcomes: [],
          steps: [{ from, to, action: { primitive: step.primitive, args: {}, target } }] };
        const skill = { id: c.id, version: b.bundleId, bundleId: b.bundleId,
          content: { app, name: "打开搜索入口", notes: "", description: "核对搜索页", steps: [step] } };
        out.push({ skill, playbook, navigation, bundleId: b.bundleId, expires: Date.parse(b.expiresAt) });
        continue;
      }
      const anchors = local.filter((p) => matches(p, content, store));
      const pb = anchors[0];
      if (!pb || anchors.length !== 1 || (trial && trial.playbookId !== pb.id)) continue;
      const skill = {
        id: c.id,
        version: b.bundleId,
        bundleId: b.bundleId,
        content: { ...content, app, name: "已验证的导航技能", notes: `任务模板：${pb.template}` },
      };
      out.push({ skill, playbook: pb, bundleId: b.bundleId, expires: Date.parse(b.expiresAt) });
    } catch {
      continue;
    }
  }
  return out;
}

/** 只有严格回放到最后一个已知节点才允许验收；绝不转给模型补做。 */
export function trialPlanner(trial: SkillTrial, store: KnowledgeStore): Planner {
  const { skill, playbook: pb } = trial;
  const stop: Step = { kind: "give_up", reason: "候选技能复验未通过页面或动作核对" };
  const follower = new SkillPlanner({
    skill,
    pages: store,
    inner: {
      async next() {
        return stop;
      },
    },
  });
  let index = 0;
  return {
    async next(view) {
      const o = view.observation;
      if (
        Date.now() >= trial.expires ||
        o.package !== pb.app ||
        o.popup ||
        o.popupDismiss ||
        ((o.inputFocused || o.composerText) && !(trial.local && index === pb.steps.length && !o.composerText &&
          (pb.steps.at(-1)?.action.target?.text ?? pb.steps.at(-1)?.action.target?.content_desc) === "搜索")) ||
        o.screenOnly ||
        !o.fingerprint
      )
        return stop;
      const page = store.lookup(pb.app, o.fingerprint);
      if (!page || page.matchedBy !== "exact" || page.nodeId !== (index ? pb.steps[index - 1]!.to : pb.steps[0]!.from)) return stop;
      if (index && (!view.lastExecution?.ok || !view.lastExecution.screenChanged || view.lastDecision?.verdict !== "allow")) return stop;
      if (index === pb.steps.length) return { kind: "claim_done", evidence: "已逐步核对页面指纹和只读导航终点" };
      const target = skill.content.steps[index]!.target;
      const label = target?.text ?? target?.content_desc;
      if (label) {
        const matches = o.elements?.filter(e => e.text === label || e.desc === label) ?? [];
        const element = matches[0];
        if (matches.length !== 1 || !element?.clickable || element.editable || element.checked !== undefined ||
            (element.desc && element.desc !== label) || (element.text && element.text !== label))
          return stop;
      }
      const step = await follower.next(view);
      if (step.kind !== "act") return stop;
      index++;
      return step;
    },
  };
}

export function trialSucceeded(trial: SkillTrial, events: readonly AnyTrajectoryEvent[]): boolean {
  const end = events.at(-1);
  if (
    end?.type !== "RunFinished" ||
    end.payload.outcome !== "success" ||
    events.some((e) =>
      ["ModelCalled", "LeakDetected", "PendingActionCreated", "AssistanceRequested", "ModeDowngraded", "Escalated"].includes(e.type),
    )
  )
    return false;
  const actions = events.filter((e) => e.type === "ActionRequested");
  const screens = events.filter((e) => e.type === "ObservationTaken");
  if (actions.length !== trial.playbook.steps.length || screens.length !== actions.length + 1) return false;
  return actions.every((a, i) => {
    const step = trial.playbook.steps[i]!;
    const guards = events.filter((e) => e.causation_id === a.event_id && e.type === "GuardDecided");
    const runs = events.filter((e) => e.causation_id === a.event_id && e.type === "ActionExecuted");
    const g = guards[0],
      r = runs[0];
    return (
      a.payload.via_skill?.skill_id === trial.skill.id &&
      a.payload.via_skill.version === trial.bundleId &&
      a.payload.primitive === step.action.primitive &&
      a.payload.target?.text === step.action.target?.text &&
      a.payload.target?.content_desc === step.action.target?.content_desc &&
      screens[i]!.payload.node_id === step.from &&
      screens[i + 1]!.payload.node_id === step.to &&
      guards.length === 1 &&
      g?.type === "GuardDecided" &&
      g.payload.verdict === "allow" &&
      g.payload.risk_tier === "R0" &&
      runs.length === 1 &&
      r?.type === "ActionExecuted" &&
      r.payload.ok &&
      r.payload.screen_changed
    );
  });
}
