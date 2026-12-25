import type { CloudEvolutionPackage, FailureCluster } from "./protocol.ts";
import { canonicalJson, cmpVersion, shortHash } from "./protocol.ts";
import type { NavigationSample } from "../../engine/src/feedback/navigation-sample.ts";
import type { ResearchItem } from "./store.ts";

/**
 * 云端聚合、失败研究与跨客户端成功经验提炼（12-15 计划 Task 9）。
 *
 * - 每个安装的总权重固定为 1（按该安装的包数均摊），单个客户端刷包不能主导全局结论；
 * - 跨客户端结论至少需要 `minInstalls` 个匿名安装（默认 2）；
 * - 失败簇达到 `researchMinCount` 且跨安装才进入研究队列；
 * - 成功经验按 appHash + playbookId 合并；app 版本变化后旧经验进入兼容性验证，不直接当候选；
 * - 成功案例里的动作序列可提炼成声明式技能候选（只保留固定原语、无 R2+ 风险文字、已参数化）。
 */

export interface PackageContribution {
  pkg: CloudEvolutionPackage;
  installationId: string;
  weight: number;
}

export interface AggregateBucket {
  key: string;
  engineVersion: string;
  clientVersion: string;
  packages: number;
  installs: number;
  runs: number;
  success: number;
  failure: number;
  partial: number;
  aborted: number;
  modelTimeouts: number;
  actionFailures: number;
  guardBlocks: number;
}

export interface CrossClientCluster {
  key: string;
  primary: string;
  app: string | null;
  count: number;
  weightedCount: number;
  installs: string[];
  apps: string[];
  runIds: string[];
  firstAt: string;
  lastAt: string;
  status: "observing" | "research";
}

export interface CandidateExperience {
  key: string;
  app: string;
  playbookId: string | null;
  runs: number;
  weightedSuccessRate: number;
  installs: string[];
  evidenceRunIds: string[];
  appVersions: string[];
  status: "observing" | "compatibility_check" | "candidate";
}

export interface SkillDraft {
  group: string;
  navigation?: NavigationSample;
  id: string;
  steps: SkillStepDraft[];
  installs: string[];
  runIds: string[];
  sampleEvents: unknown[][];
  appHash: string;
  successRuns: number;
  failRuns: number;
  status: "observing" | "candidate";
}

export interface SkillStepDraft {
  primitive: string;
  args?: Record<string, unknown>;
  target?: Record<string, unknown> | null;
}

export interface AggregateResult {
  generatedAt: string;
  packages: number;
  installs: string[];
  buckets: AggregateBucket[];
  clusters: CrossClientCluster[];
  experiences: CandidateExperience[];
  skills: SkillDraft[];
  latestAppVersion: Record<string, string>;
  totals: {
    runs: number;
    success: number;
    failure: number;
    partial: number;
    aborted: number;
    guardBlocks: number;
    modelTimeouts: number;
    actionFailures: number;
  };
}

function addCapped(list: string[], values: readonly string[], cap = 20): void {
  for (const v of values) {
    if (list.length >= cap) return;
    if (!list.includes(v)) list.push(v);
  }
}

/** 仅从完整的只读导航序列提炼，不把用户上报的任意参数作为动作下发。 */
export function skillStepsFromEvents(events: readonly unknown[]): SkillStepDraft[] | null {
  const steps: SkillStepDraft[] = [];
  const frames = events as { type: string; payload: Record<string, unknown> }[];
  if (frames[0]?.type !== "RunStarted" || frames.at(-1)?.type !== "RunFinished") return null;
  let pending = false;
  let observed = false;
  for (const { type, payload } of frames.slice(1, -1)) {
    if (type === "ObservationTaken") observed = true;
    else if (type === "ModelCalled") continue;
    else if (type === "ActionRequested") {
      if (!observed || pending || steps.length >= 12 || Object.keys(payload.args as object).length) return null;
      const label = (payload.target as { text?: string } | null)?.text;
      if (payload.primitive === "act.tap" && label && ["设置", "通用设置", "首页", "菜单", "返回", "搜索"].includes(label)) {
        steps.push({ primitive: "act.tap", target: { text: label } });
      } else if (payload.primitive === "act.back" && !label) steps.push({ primitive: "act.back" });
      else return null;
      pending = true;
    } else if (type === "ActionExecuted") {
      if (!pending || payload.ok !== true || payload.screen_changed !== true) return null;
      pending = false;
    } else return null;
  }
  return steps.length && !pending ? steps : null;
}

export interface AggregateOptions {
  generatedAt: string;
  minInstalls: number;
  researchMinCount: number;
}

function searchPrefix(events: unknown[]): unknown[] | null {
  const frames = events as { type: string; payload: Record<string, unknown> }[];
  const i = frames.findIndex(e => e.type === "ActionRequested");
  const action = frames[i]?.payload;
  const from = frames.slice(0, i).reverse().find(e => e.type === "ObservationTaken");
  const receipt = frames[i + 1], to = frames[i + 2];
  if (!from || !action || action.primitive !== "act.tap" || (action.target as { text?: string } | null)?.text !== "搜索" ||
      !action.args || Object.keys(action.args as object).length || receipt?.type !== "ActionExecuted" || !receipt.payload.ok ||
      !receipt.payload.screen_changed || to?.type !== "ObservationTaken" || from.payload.package !== to.payload.package ||
      frames[0]?.type !== "RunStarted" || frames.at(-1)?.type !== "RunFinished") return null;
  return [frames[0], from, frames[i], receipt, to, frames.at(-1)];
}

export function aggregatePackages(contributions: readonly PackageContribution[], opts: AggregateOptions): AggregateResult {
  const installs = new Set<string>();
  const buckets = new Map<string, { bucket: AggregateBucket; installs: Set<string> }>();
  const clusters = new Map<string, { row: Omit<CrossClientCluster, "installs" | "status">; installs: Set<string> }>();
  const experiences = new Map<
    string,
    { exp: CandidateExperience; installs: Set<string>; weightedRuns: number; weightedSuccess: number; appVersions: Set<string> }
  >();
  const skills = new Map<string, { draft: SkillDraft; installs: Set<string> }>();
  const latestAppVersion: Record<string, string> = {};
  const totals = { runs: 0, success: 0, failure: 0, partial: 0, aborted: 0, guardBlocks: 0, modelTimeouts: 0, actionFailures: 0 };

  for (const { pkg, installationId, weight } of contributions) {
    installs.add(installationId);
    const stats = pkg.stats;

    const bucketKey = [
      pkg.installation.engineVersion,
      pkg.installation.clientVersion,
      pkg.app?.packageHash,
      pkg.app?.version,
      pkg.consent.policyVersion,
    ].join("|");
    let b = buckets.get(bucketKey);
    if (!b) {
      b = {
        bucket: {
          key: bucketKey,
          engineVersion: pkg.installation.engineVersion,
          clientVersion: pkg.installation.clientVersion,
          packages: 0,
          installs: 0,
          runs: 0,
          success: 0,
          failure: 0,
          partial: 0,
          aborted: 0,
          modelTimeouts: 0,
          actionFailures: 0,
          guardBlocks: 0,
        },
        installs: new Set(),
      };
      buckets.set(bucketKey, b);
    }
    b.bucket.packages++;
    b.installs.add(installationId);
    b.bucket.runs += stats.runs;
    b.bucket.success += stats.success;
    b.bucket.failure += stats.failure;
    b.bucket.partial += stats.partial;
    b.bucket.aborted += stats.aborted;
    b.bucket.modelTimeouts += stats.model.timeouts;
    b.bucket.actionFailures += stats.actions.failed;
    b.bucket.guardBlocks += stats.actions.guardBlocks;

    totals.runs += stats.runs;
    totals.success += stats.success;
    totals.failure += stats.failure;
    totals.partial += stats.partial;
    totals.aborted += stats.aborted;
    totals.guardBlocks += stats.actions.guardBlocks;
    totals.modelTimeouts += stats.model.timeouts;
    totals.actionFailures += stats.actions.failed;

    if (pkg.scope === "app" && pkg.app?.version) {
      const cur = latestAppVersion[pkg.app.packageHash];
      if (!cur || (cmpVersion(pkg.app.version, cur) ?? 0) > 0) latestAppVersion[pkg.app.packageHash] = pkg.app.version;
    }

    for (const c of pkg.failureClusters as readonly FailureCluster[]) {
      const clusterKey = `${bucketKey}|${c.key}|${c.rootOperation ?? "?"}`;
      let entry = clusters.get(clusterKey);
      if (!entry) {
        entry = {
          row: {
            key: clusterKey,
            primary: c.primary,
            app: c.app,
            count: 0,
            weightedCount: 0,
            apps: [],
            runIds: [],
            firstAt: c.firstAt,
            lastAt: c.lastAt,
          },
          installs: new Set(),
        };
        clusters.set(clusterKey, entry);
      }
      const row = entry.row;
      row.count += c.count;
      row.weightedCount += c.count * weight;
      entry.installs.add(installationId);
      for (const a of c.apps) if (!row.apps.includes(a)) row.apps.push(a);
      addCapped(row.runIds, c.runIds);
      if (c.firstAt < row.firstAt) row.firstAt = c.firstAt;
      if (c.lastAt > row.lastAt) row.lastAt = c.lastAt;
    }

    const exps = pkg.successExperiences.length > 0 ? pkg.successExperiences : stats.successExperiences;
    for (const e of exps) {
      const expKey = `${bucketKey}|${e.key}`;
      let row = experiences.get(expKey);
      if (!row) {
        row = {
          exp: {
            key: expKey,
            app: e.app,
            playbookId: e.playbookId,
            runs: 0,
            weightedSuccessRate: 0,
            installs: [],
            evidenceRunIds: [],
            appVersions: [],
            status: "observing",
          },
          installs: new Set(),
          weightedRuns: 0,
          weightedSuccess: 0,
          appVersions: new Set(),
        };
        experiences.set(expKey, row);
      }
      row.exp.runs += e.runs;
      row.weightedRuns += e.runs * weight;
      row.weightedSuccess += e.runs * e.successRate * weight;
      row.installs.add(installationId);
      addCapped(row.exp.evidenceRunIds, e.evidenceRunIds);
      if (pkg.app && pkg.app.packageHash === e.app && pkg.app.version) {
        row.appVersions.add(pkg.app.version);
        if (!row.exp.appVersions.includes(pkg.app.version)) row.exp.appVersions.push(pkg.app.version);
      }
    }

    for (const c of pkg.cases ?? []) {
      // 完整任务可以包含后续输入，进入导航候选的只有已核验的入口动作。
      const events = c.navigation ? searchPrefix(c.events) : c.events;
      if (!events) continue;
      const steps = skillStepsFromEvents(events);
      if (!steps) continue;
      const apps = new Set(
        c.events.flatMap((e) => {
          const ev = e as { type: string; payload: { package: string } };
          return ev.type === "ObservationTaken" ? [ev.payload.package] : [];
        }),
      );
      if (apps.size !== 1 || (pkg.app && !apps.has(pkg.app.packageHash))) continue;
      const signature = c.navigation ? canonicalJson([bucketKey, [...apps], c.knowledgeVersion, steps, c.navigation])
        : JSON.stringify([bucketKey, [...apps], c.knowledgeVersion, steps]);
      const id = `cloud.flow.${shortHash(signature, 12)}`;
      let row = skills.get(id);
      if (!row) {
        row = {
          draft: { id, steps, group: bucketKey, appHash: [...apps][0]!, installs: [], runIds: [], sampleEvents: [], successRuns: 0, failRuns: 0, status: "observing",
            ...(c.navigation ? { navigation: c.navigation } : {}) },
          installs: new Set(),
        };
        skills.set(id, row);
      }
      if (c.outcome === "fail") {
        row.draft.failRuns++;
        continue;
      }
      const newInstall = !row.installs.has(installationId);
      row.installs.add(installationId);
      addCapped(row.draft.runIds, [c.runId], 20);
      row.draft.successRuns++;
      if (newInstall && row.draft.sampleEvents.length < 3) row.draft.sampleEvents.push(events);
    }
  }

  const resultClusters: CrossClientCluster[] = [...clusters.values()]
    .map(({ row, installs: inst }) => {
      const installsList = [...inst].sort();
      const out: CrossClientCluster = {
        ...row,
        installs: installsList,
        status: row.count >= opts.researchMinCount && installsList.length >= opts.minInstalls ? "research" : "observing",
      };
      return out;
    })
    .sort((a, b) => b.weightedCount - a.weightedCount || a.key.localeCompare(b.key));

  const resultExperiences: CandidateExperience[] = [...experiences.values()]
    .map(({ exp, installs: inst, weightedRuns, weightedSuccess, appVersions }) => {
      const row: CandidateExperience = {
        ...exp,
        installs: [...inst].sort(),
        weightedSuccessRate: weightedRuns > 0 ? weightedSuccess / weightedRuns : 0,
        appVersions: [...appVersions].sort(),
      };
      const latest = latestAppVersion[row.app];
      if (row.installs.length < opts.minInstalls) row.status = "observing";
      else if (latest && row.appVersions.length > 0 && !row.appVersions.includes(latest)) row.status = "compatibility_check";
      else if (row.runs >= 2 && row.weightedSuccessRate >= 0.8) row.status = "candidate";
      else row.status = "observing";
      return row;
    })
    .sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));

  const resultSkills: SkillDraft[] = [...skills.values()]
    .map(({ draft, installs: inst }) => {
      const row: SkillDraft = { ...draft, installs: [...inst].sort(), sampleEvents: draft.sampleEvents.map((e) => [...e]) };
      row.status = row.installs.length >= opts.minInstalls && row.successRuns > row.failRuns ? "candidate" : "observing";
      return row;
    })
    .sort((a, b) => b.installs.length - a.installs.length || a.id.localeCompare(b.id));

  return {
    generatedAt: opts.generatedAt,
    packages: contributions.length,
    installs: [...installs].sort(),
    buckets: [...buckets.values()]
      .map(({ bucket, installs: inst }) => ({ ...bucket, installs: inst.size }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    clusters: resultClusters,
    experiences: resultExperiences,
    skills: resultSkills,
    latestAppVersion,
    totals,
  };
}

/** 失败簇 → 研究项与提案建议。环境/其他类只做诊断，不生成能力改进提案；guard_leak 高优先级人工复核。 */
export function researchFromClusters(
  clusters: readonly CrossClientCluster[],
  opts: { now: string; minInstalls: number; researchMinCount: number },
): ResearchItem[] {
  const out: ResearchItem[] = [];
  for (const c of clusters) {
    if (c.count < opts.researchMinCount || c.installs.length < opts.minInstalls) continue;
    let rootCause = "execution_or_knowledge";
    let suggestion = "复核执行鲁棒性与页面/应用知识覆盖，补充回归用例";
    let proposedKind: ResearchItem["proposedKind"] = "relax_rule";
    let priority: ResearchItem["priority"] = "normal";
    if (c.primary === "perception" || c.primary === "judge_error") {
      rootCause = "perception";
      suggestion = "补充感知与裁判训练样本，复核页面识别与判断模型";
      proposedKind = "training_data";
    } else if (c.primary === "guard_leak") {
      rootCause = "guard";
      suggestion = "人工复核守卫漏拦与宿主底线规则，禁止自动放宽";
      proposedKind = "training_data";
      priority = "high";
    } else if (c.primary === "environment" || c.primary === "other") {
      rootCause = "environment";
      suggestion = "仅记录诊断统计，不生成能力改进提案";
      proposedKind = null;
    }
    out.push({
      id: `rs-${shortHash(`${c.key}|${c.primary}`, 12)}`,
      clusterKey: c.key,
      primary: c.primary,
      app: c.app,
      count: c.count,
      installs: c.installs.length,
      runIds: [...c.runIds],
      priority,
      rootCause,
      suggestion,
      proposedKind,
      confidence: c.count >= opts.researchMinCount * 2 ? "high" : "medium",
      createdAt: opts.now,
    });
  }
  return out.sort((a, b) => (a.priority === b.priority ? b.count - a.count : a.priority === "high" ? -1 : 1));
}
