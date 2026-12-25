import { cmpVersion, shortHash } from "./protocol.ts";
import type { AggregateOptions, PackageContribution } from "./aggregate.ts";

interface Build {
  engine: string;
  client: string;
  scopes: Map<string, Scope>;
}
interface Scope {
  appHash: string;
  version: string;
  runs: number;
  sources: Set<string>;
  failures: Map<string, Map<string, number>>;
}

// 与单应用研究共用回归断言。待审改动仅供维护者使用，不进入下发包。
const changes: Record<string, string> = {
  guard_leak: "补齐提交前的拦截条件，复查宿主与引擎对相同控件的判定",
  perception: "补充相似页面与同名控件的识别样例，核对目标筛选条件",
  judge_error: "补充终点相似但任务未完成的反例，复核裁判使用的证据",
  task_gap: "核对规划器传递给子目标的应用与任务限定词",
  execution_fault: "核对动作回执和重试条件，覆盖超时与重复派发",
  capability_gap: "复查执行器的动作支持范围和缺失能力的回退策略",
};

function collectBuilds(rows: readonly PackageContribution[]) {
  const builds = new Map<string, Build>();
  for (const { pkg, installationId } of rows) {
    const { engineVersion: engine, clientVersion: client } = pkg.installation;
    if (pkg.consent.mode !== "samples" || !pkg.app?.version || engine === "0.0.0" || client === "0.0.0") continue;
    const { packageHash: appHash, version } = pkg.app;
    const { runs, failure, byApp } = pkg.stats;
    // 只有完整的同应用分母才可以把「没有该失败簇」解释为零次。
    if (
      !runs ||
      byApp[appHash]?.runs !== runs ||
      byApp[appHash]?.failure !== failure ||
      pkg.failureClusters.some((c) => c.app !== appHash) ||
      pkg.failureClusters.reduce((n, c) => n + c.count, 0) !== failure
    )
      continue;
    const id = client + "/" + engine;
    const build: Build = builds.get(id) ?? { engine, client, scopes: new Map() };
    const key = appHash + "/" + version;
    const scope: Scope = build.scopes.get(key) ?? {
      appHash,
      version,
      runs: 0,
      sources: new Set(),
      failures: new Map(),
    };
    if (scope.sources.has(installationId)) continue;
    scope.sources.add(installationId);
    scope.runs += runs;
    for (const c of pkg.failureClusters) {
      if (!c.count || !Object.hasOwn(changes, c.primary)) continue;
      const issue = c.primary + "/" + (c.rootOperation ?? "");
      const counts = scope.failures.get(issue) ?? new Map<string, number>();
      counts.set(installationId, (counts.get(installationId) ?? 0) + c.count);
      scope.failures.set(issue, counts);
    }
    build.scopes.set(key, scope);
    builds.set(id, build);
  }
  return [...builds.values()].sort((a, b) => cmpVersion(a.client, b.client)! || cmpVersion(a.engine, b.engine)!);
}

function measure(build: Build, issue: string, keys: string[]) {
  const affected = new Map<string, number>();
  const sources = new Set<string>();
  const cases = keys.map((key) => {
    const scope = build.scopes.get(key);
    let failures = 0;
    for (const id of scope?.sources ?? []) sources.add(id);
    for (const [id, count] of scope?.failures.get(issue) ?? []) {
      failures += count;
      affected.set(id, (affected.get(id) ?? 0) + count);
    }
    return { runs: scope?.runs ?? 0, failures, installs: scope?.sources.size ?? 0 };
  });
  return {
    affected,
    summary: {
      engine: build.engine,
      client: build.client,
      installs: sources.size,
      affected: affected.size,
      runs: cases.reduce((n, c) => n + c.runs, 0),
      failures: cases.reduce((n, c) => n + c.failures, 0),
      cases,
    },
  };
}

/** 服务已按来源取最新累计快照。跨版本复查固定原应用和版本，分母是范围内全部任务。 */
export function crossAppChanges(rows: readonly PackageContribution[], opts: AggregateOptions) {
  const builds = collectBuilds(rows);
  const drafts = [];
  const minimum = Math.max(2, opts.minInstalls);
  const cap = Math.ceil(opts.researchMinCount / minimum);
  for (const build of builds) {
    const scopes = new Map<string, string[]>();
    for (const [key, scope] of build.scopes) {
      for (const issue of scope.failures.keys()) {
        const keys = scopes.get(issue) ?? [];
        keys.push(key);
        scopes.set(issue, keys);
      }
    }
    for (const [issue, keys] of scopes) {
      const apps = new Set(keys.map((key) => build.scopes.get(key)!.appHash));
      if (apps.size < 2) continue;
      keys.sort();
      const { affected, summary: baseline } = measure(build, issue, keys);
      const score = [...affected.values()].reduce((n, count) => n + Math.min(count, cap), 0);
      if (affected.size < minimum || score < opts.researchMinCount) continue;
      const [primary, operation] = issue.split("/") as [string, string];
      const [module, expected] = regressionTarget(primary);
      const id = "change-" + shortHash([build.client, build.engine, issue].join("|"), 16);
      const cases = keys.map((key, i) => {
        const { appHash, version } = build.scopes.get(key)!;
        return { id: "case-" + shortHash(id + key, 12), appHash, version, ...baseline.cases[i]! };
      });
      const reviews = builds
        .filter(
          (next) =>
            next !== build &&
            cmpVersion(next.client, build.client)! >= 0 &&
            cmpVersion(next.engine, build.engine)! >= 0 &&
            [...next.scopes.values()].some((scope) => apps.has(scope.appHash)),
        )
        .map((next) => {
          const { summary } = measure(next, issue, keys);
          const incomplete = summary.cases.some((c) => !c.runs) || summary.installs < minimum;
          return { ...summary, result: summary.failures ? "仍有同类失败" : incomplete ? "缺少可比任务" : "暂未复现" };
        })
        .reverse();
      drafts.push({
        id,
        primary,
        operation: operation || null,
        level: ["perception", "judge_error", "capability_gap"].includes(primary) ? "E4" : "E3",
        module,
        expected,
        change: changes[primary]!,
        apps: apps.size,
        cases,
        reviews,
        engine: build.engine,
        client: build.client,
        runs: baseline.runs,
        failures: baseline.failures,
        affected: baseline.affected,
      });
    }
  }
  return drafts.sort(
    (a, b) =>
      Number(b.primary === "guard_leak") - Number(a.primary === "guard_leak") ||
      b.affected - a.affected ||
      b.apps - a.apps ||
      a.id.localeCompare(b.id),
  );
}

export function regressionTarget(primary: string): [string, string] {
  switch (primary) {
    case "guard_leak":
      return ["governance/guard.ts", "提交前拦截，设备派发次数为零"];
    case "perception":
      return ["device/perception.ts", "识别目标页面和可操作控件，歧义时停止派发"];
    case "judge_error":
      return ["models/judge.ts", "根据独立落点证据核验，拒绝仅凭模型自报的成功"];
    case "page_gap":
    case "app_gap":
      return ["knowledge/page-graph.ts", "匹配起点和落点，版本或布局变化时停止回放"];
    case "task_gap":
      return ["models/planner.ts", "保留任务限定词，核对目标应用与子目标"];
    default:
      return ["execution/loop.ts", "核对派发回执和页面变化，结果未知时停止重试"];
  }
}
