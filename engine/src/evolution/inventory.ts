import { representativeTasks } from "../../../shared/representative-tasks.ts";
import { representativeTask } from "./representative-tasks.ts";
import { join } from "node:path";
import { localTrials } from "./navigation-skills.ts";
import { demonstratedSearches } from "./demonstrated-search.ts";
import { summarizeRun } from "./telemetry.ts";
import { eligibleSkills } from "../feedback/skill-trial.ts";
import { SkillManager } from "../skills/manager.ts";
import { listRuns, listScopes, readRun } from "../trajectory/writer.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import { playbookState, templateKey } from "../knowledge/playbook.ts";
import { isStale } from "../knowledge/staleness.ts";
import { isSuspect } from "../knowledge/pollution.ts";

/** 本地查询。只返回当前分区可证明的状态和计数，排除原任务和具体参数。 */
export function inventory(dataDir: string, hostVersion: string, app: string, version: string, locale: string, now: number) {
  const store = KnowledgeStore.open(join(dataDir, "knowledge"));
  const graph = store.graph(app)?.toSnapshot();
  const pages = graph?.nodes.filter(n => !n.invalid) ?? [];
  const pageIds = new Set(pages.map(n => n.id));
  const paths = graph?.edges.filter(e => !e.invalid && pageIds.has(e.from) && pageIds.has(e.to)) ?? [];
  const profiles = pages.flatMap(n => n.profiles ?? []).filter(p => p.environment.version === version && p.environment.locale === locale);
  const books = store.allPlaybooks().filter(p => p.app === app && !p.invalid);
  const known = new Set(books.map(p => templateKey(p.template)));
  const covered = new Set(books.filter(pb => playbookState(pb, now) === "trusted" && !isStale(pb, now) && !isSuspect(pb, now) &&
    store.playbookPrecondition(pb, now).ok && pb.outcomes.some(o => o.success && o.appVersion === version)).map(p => templateKey(p.template)));
  const manager = SkillManager.open(join(dataDir, "skills"));
  const local = localTrials(store, dataDir, now, false, true).filter(t => t.playbook.app === app);
  const skills = manager.list().filter(s => s.content.app === app && s.usage.state !== "archived").map(s => {
    const trial = local.find(t => t.skill.id === s.id);
    const verifiedApp = s.usage.verifiedApp ?? (trial?.ready ? trial.playbook.outcomes.filter(o => o.success && o.appVersion).at(-1)?.appVersion : undefined);
    const verified = !!trial?.ready && !!version && version === verifiedApp;
    const labels = trial?.playbook.steps.map(step => step.action.target?.text ?? step.action.target?.content_desc) ?? [];
    return { id: s.id, version: s.version, name: labels.length ? labels.join(" → ") : s.content.name,
      source: s.createdBy === "user" ? "user" : s.createdBy === "maintainer" ? "maintainer" : "local",
      verified, verifiedApp: verifiedApp ?? null, verifiedAt: s.usage.lastTrialAt ?? null,
      trial: trial?.playbook.id ?? null, steps: s.content.steps.length };
  });
  for (const trial of demonstratedSearches(dataDir, app, { version, locale }, now)) {
    skills.push({ id: trial.skill.id, version: trial.skill.version, name: trial.skill.content.name, source: trial.exploration ? "exploration" : "demonstration",
      verified: !!trial.ready, verifiedApp: trial.ready ? version : null, verifiedAt: trial.checkedAt ?? null,
      trial: trial.playbook.id, steps: trial.playbook.steps.length });
  }
  for (const state of ["promoted", "candidate"] as const) {
    const trials = eligibleSkills(store, dataDir, hostVersion, state, now, { version, locale });
    for (const trial of trials.filter(t => t.playbook.app === app)) {
      const record = store.listBuiltinCandidates({ state, bundleId: trial.bundleId }).find(c => c.id === trial.skill.id);
      skills.push({ id: trial.skill.id, version: trial.bundleId, name: trial.skill.content.name,
        source: "public", verified: !!record?.validation?.passed && !!trial.navigation,
        verifiedApp: trial.navigation?.version ?? null, verifiedAt: record?.validation?.at ?? null,
        trial: null, steps: trial.playbook.steps.length });
    }
  }
  const root = join(dataDir, "trajectory");
  const counted = new Set<string>();
  let independent = 0;
  let attempts = 0;
  let completed = 0;
  const tasks = representativeTasks(app);
  for (const scope of listScopes(root)) {
    for (const runId of listRuns(root, scope)) {
      if (counted.has(runId)) continue;
      const { events, corruptLines } = readRun(root, scope, runId);
      const start = events.find(e => e.type === "RunStarted")?.payload;
      if (corruptLines || start?.origin !== "chat" || start.trigger !== "user" || start.target_app !== app ||
          !version || start.app_environment?.version !== version || start.read_only || start.demonstration_run_id) continue;
      const summary = summarizeRun({ runId, events });
      if (!summary?.usage || !(Date.parse(summary.at) >= now - 30 * 86_400_000 && Date.parse(summary.at) <= now)) continue;
      const replay = summary.usage.replays.filter(r => r.attempted > 0);
      counted.add(runId);
      if (replay.length) attempts++;
      const passed = summary.outcome === "success" && summary.usage.verification === "passed" && !summary.usage.uncertain;
      const reused = passed && replay.length > 0 && replay.every(r => r.independent);
      if (reused) independent++;
      // 入口片段可以独立走通，整项任务还要排除后续由模型接手的设备动作。
      const full = reused && events.every(e => e.type !== "ActionRequested" || e.payload.replay);
      if (full) completed++;
      const name = representativeTask(app, start.task_text);
      const row = tasks.find(t => t.name === name);
      if (row) {
        row.tasks++;
        if (passed && !summary.usage.human) row.passed++;
        if (full) row.independent++;
      }
    }
  }
  return { app, version, pages: pages.length, paths: paths.length, profiles: profiles.length,
    templates: known.size, covered: covered.size, attempts, independent, recent: { eligible: counted.size, completed, tasks }, skills };
}
