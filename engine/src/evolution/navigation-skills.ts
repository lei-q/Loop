import { acceptsEnvironment } from "../knowledge/revision.ts";
import { layoutOf, type AppEnvironment } from "../shared/page-features.ts";
import { join } from "node:path";
import { NAV_LABELS } from "../feedback/cloud-profile.ts";
import type { SkillTrial } from "../feedback/skill-trial.ts";
import { playbookState, templateOf, templateKey, type Playbook, type PlaybookStep } from "../knowledge/playbook.ts";
import { isSuspect } from "../knowledge/pollution.ts";
import { isStale } from "../knowledge/staleness.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import { SkillManager } from "../skills/manager.ts";
import { contentVersion } from "../skills/skill-port.ts";
import { serializeSkillContent } from "../skills/content.ts";
import { fixatePlaybook, fixatedSkill } from "./fixate.ts";

/** 自动固化与直接回放共用相同的短导航范围。 */
export function navigationStep({ from, to, action }: PlaybookStep): boolean {
  const t = action.target;
  return from !== to && action.primitive === "act.tap" && !Object.keys(action.args).length &&
    !!t && NAV_LABELS.has(t.text ?? t.content_desc ?? "") && (!t.content_desc || !t.text || t.content_desc === t.text);
}

export function shortNavigation(pb: Playbook, now: number): boolean {
  return playbookState(pb, now) === "trusted" && !isStale(pb, now) && !isSuspect(pb, now) &&
    pb.steps.length > 0 && pb.steps.length <= 5 && pb.steps.every(navigationStep);
}

/** 跨任务的公共前缀只允许在同一个应用、同一组页面和同一导航意图下复用。 */
export function navigationIntent(template: string): string | null {
  const key = templateKey(template);
  if (/(?:不|别|禁止|仅|只|勿|无需|跳过|先|如果|除非|取消|退出|返回)/.test(key)) return null;
  if (/^(?:在|打开|去)?(?:抖音|小红书|美团|微信)?[，, ]*搜索“\{参数(?:1)?\}”/.test(key)) return "搜索";
  if (/^(?:打开|进入|查看)(?:通用)?设置/.test(key)) return "设置";
  return null;
}

export function candidateNavigations(store: KnowledgeStore, now: number): Playbook[] {
  const candidates: Playbook[] = [];
  const prefixes = new Map<string, { steps: PlaybookStep[]; sources: Playbook[]; intent: string }>();
  for (const pb of store.allPlaybooks()) {
    if (!store.playbookPrecondition(pb, now).ok || isSuspect(pb, now) || isStale(pb, now)) continue;
    if (shortNavigation(pb, now)) candidates.push(pb);
    const intent = navigationIntent(pb.template);
    if (!intent || pb.invalid) continue;
    const steps: PlaybookStep[] = [];
    for (const step of pb.steps.slice(0, 5)) {
      if (!navigationStep(step)) break;
      steps.push(step);
      if ((step.action.target?.text ?? step.action.target?.content_desc) !== intent) continue;
      const key = JSON.stringify([pb.app, intent, steps]);
      const row = prefixes.get(key) ?? { steps: [...steps], sources: [], intent };
      row.sources.push(pb);
      prefixes.set(key, row);
      break;
    }
  }
  for (const { sources, steps, intent } of prefixes.values()) {
    if (new Set(sources.map(p => templateKey(p.template))).size < 2) continue;
    const app = sources[0]!.app;
    const samples = new Map<string, Playbook["outcomes"][number]>();
    for (const pb of sources) {
      for (const o of pb.outcomes) if (o.runId) samples.set(o.runId, o);
    }
    const id = "fragment-" + contentVersion(JSON.stringify([app, intent, steps])).slice(0, 16);
    const fragment = { id, app, steps, template: "进入" + intent + "页", outcomes: [...samples.values()], invalid: false,
      sources: sources.map(p => p.id).sort() };
    if (shortNavigation(fragment, now)) candidates.push(fragment);
  }
  return candidates;
}

/** 候选只由空闲维护生成。重新计算步骤和版本，拒绝被编辑或失去可信来源的自动技能。 */
export function localTrials(store: KnowledgeStore, dataDir: string, now: number, create = false, manual = false): SkillTrial[] {
  const manager = SkillManager.open(join(dataDir, "skills"));
  const trials: SkillTrial[] = [];
  for (const pb of candidateNavigations(store, now)) {
    const built = fixatedSkill(store, pb.id, now, pb);
    if ("error" in built) continue;
    if (create && !manager.get(built.id)) fixatePlaybook(manager, store, pb.id, { now, fragment: pb });
    const skill = manager.get(built.id);
    const usage = manager.usageOf(built.id);
    if (!skill || skill.createdBy !== "agent" || !usage || usage.state === "archived") continue;
    const dependency = skill.dependency;
    if (dependency && (dependency.playbookId !== pb.id || dependency.version !== built.dependency.version ||
        !Array.isArray(dependency.sources) || !dependency.sources.every(id => built.dependency.sources.includes(id)))) continue;
    const version = contentVersion(serializeSkillContent(built.content));
    if (version !== skill.version || serializeSkillContent(skill.content) !== serializeSkillContent(built.content)) continue;
    const ready = usage.state === "active" && usage.verifiedVersion === version;
    if (!manual && !ready && ((usage.trialFailures ?? 0) >= 3 || (usage.lastTrialAt && now - usage.lastTrialAt < 86_400_000))) continue;
    const environments = usage.verifiedEnvironment ? [usage.verifiedEnvironment] : pb.revision?.environments;
    trials.push({ skill: { ...skill, environments }, playbook: pb, bundleId: version, expires: now + 600_000, local: true,
      ready, verifiedApp: usage.verifiedApp });
  }
  return trials;
}


/** 只提示已有导航原语的固定标签，技能正文、任务模板和账号信息不进页面提示。 */
export function navigationHints(trials: readonly SkillTrial[], node: string, environment: AppEnvironment,
  screen: {width:number;height:number} | undefined, goal:string) {
  const template = templateKey(templateOf(goal).template);
  const intent = navigationIntent(template);
  const hints = new Set<string>();
  for (const trial of trials) {
    if (!trial.ready || trial.verifiedApp !== environment.version ||
        !acceptsEnvironment(trial.skill.environments,environment,layoutOf(screen))) continue;
    const book = trial.playbook;
    if (templateKey(book.template) !== template && !(intent && book.id.startsWith("fragment-") && book.template === "进入"+intent+"页")) continue;
    const steps = book.steps.filter(step=>step.from===node && navigationStep(step));
    if (steps.length !== 1) continue;
    const target = steps[0]!.action.target!;
    const label = target.text ?? target.content_desc;
    if (label) hints.add("本机验证过的下一步入口：「"+label+"」，请核对当前控件");
    if (hints.size >= 2) break;
  }
  return [...hints];
}
