import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { ANCHORS } from "../../../engine/src/shared/page-features.ts";
import { Confidence, type Outcome } from "../../../engine/src/shared/confidence.ts";
import { AppProfiles, type AppProfile } from "../../../engine/src/knowledge/app-profile.ts";
import { PageGraph, type GraphSnapshot } from "../../../engine/src/knowledge/page-graph.ts";
import { checkPrecondition } from "../../../engine/src/knowledge/precondition.ts";
import { isStale } from "../../../engine/src/knowledge/staleness.ts";
import { dependencyFailures, isSuspect } from "../../../engine/src/knowledge/pollution.ts";
import { templateKey, playbookState, type Playbook } from "../../../engine/src/knowledge/playbook.ts";
import { validNavigation, type NavigationSample } from "../../../engine/src/feedback/navigation-sample.ts";
import { contentVersion } from "../../../engine/src/skills/skill-port.ts";
import { appHashOf } from "../../../cloud/src/protocol.ts";
import type { SkillRecord, SkillUsage } from "../../../engine/src/skills/manager.ts";
import type { SkillStep } from "../../../engine/src/skills/sandbox.ts";
import type { BuiltinBundle } from "../../../engine/src/feedback/builtin-bundle.ts";
import type { BuiltinCandidateRecord } from "../../../engine/src/knowledge/store.ts";
import { dedupeSummaries, type RunSummary } from "../../../engine/src/evolution/telemetry.ts";
import platforms from "../../../src/loop/platforms.json";

// Only structural data reaches the browser. Paths, free-form labels, task templates and account IDs stay local.
export const knowledgeRef = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 16);
const version = (v?: string | null) => (typeof v === "string" && /^\d+(?:\.\d+){1,4}$/.test(v) ? v : "");
const ref = (s: string) =>
  /^(?:cloud\.flow\.[a-f0-9]{12}|(?:rb|bnd)-[a-f0-9]{16}|v-[a-f0-9]{12}|pb-[a-f0-9]{12})$/.test(s)
    ? s
    : knowledgeRef(String(s));
const pageRef = (s: string) => knowledgeRef(s).slice(0, 8);
const labels = (items: readonly string[]) => ANCHORS.filter((a) => items.includes(a));
const actions = new Map(
  Object.entries({
    tap: "点击",
    back: "返回",
    input: "输入参数",
    clear_input: "清空",
    swipe: "滑动",
    wait: "等待",
    key: "按键",
    launch: "打开应用",
    deeplink: "直达",
  }),
);
function stepLabel(step: SkillStep) {
  const action = actions.get(step.primitive.replace(/^act\./, "")) ?? "其他动作";
  const name = step.target?.text || step.target?.content_desc;
  return name && labels([name]).length ? action + "「" + name + "」" : action;
}
function counts(outcomes: Outcome[]) {
  return {
    success: outcomes.filter((o) => o.success).length,
    total: outcomes.length,
    versions: [
      ...new Set(
        outcomes
          .filter((o) => o.success)
          .map((o) => version(o.appVersion))
          .filter(Boolean),
      ),
    ],
  };
}

interface Skill {
  id: string;
  rev: string;
  source: string;
  state: string;
  appVersion: string;
  steps: string[];
  route?: NavigationSample;
  book?: string;
  bundle?: string;
  rollback?: string;
  verifiedEdges?: number;
  fixtures?: number;
  expires?: number;
  at?: number;
}
interface Snapshot {
  graph: GraphSnapshot;
  books: Playbook[];
  profiles: AppProfile[];
  skills: Skill[];
  runs: RunSummary[];
}

function project(scope: string, snapshot: Snapshot, now: number) {
  const { graph, books, profiles, skills, runs } = snapshot;
  const app = graph.app;
  const name = platforms.find((p) => p.package === app)?.name ?? (app === "com.sankuai.meituan" ? "美团" : app);
  const map = PageGraph.fromSnapshot(graph);
  const pages = graph.nodes.map((n) => ({
    id: pageRef(n.id),
    invalid: n.invalid,
    home: n.isHome,
    fingerprints: n.fingerprints.filter((f) => /^[a-f0-9]{16}$/.test(f)).map((f) => "page-" + f),
    version: version(n.lastVerifiedVersion),
    profiles: (n.profiles ?? []).map((p) => ({
      appVersion: version(p.environment.version),
      rev: ref(p.version),
      locale: /^[a-z]{2}(?:[-_][a-zA-Z]{2})?$/.test(p.environment.locale) ? p.environment.locale : "",
      layout: ["portrait", "landscape", "square"].includes(p.features.layout) ? p.features.layout : "unknown",
      anchors: labels(p.features.anchors),
      dynamic: !!p.features.dynamic,
      input: !!p.features.input,
      containers: (["left", "right", "top", "bottom", "main"] as const).filter((c) =>
        p.features.containers.includes(c),
      ),
      ...counts(p.evidence),
      trusted: !n.invalid && new Confidence(p.evidence).isTrusted(now),
    })),
  }));
  const edges = graph.edges.map((e) => ({
    id: ref(e.id),
    from: pageRef(e.from),
    to: pageRef(e.to),
    action: stepLabel(e.action),
    state: map.node(e.from)?.invalid || map.node(e.to)?.invalid ? "invalid" : map.edgeState(e.id, now),
    version: version(e.lastVerifiedVersion),
    negatives: e.negatives.length,
    ...counts(e.outcomes),
  }));
  const paths = books
    .filter((b) => b.app === app)
    .map((book) => {
      const state = !checkPrecondition(book, map).ok
        ? "invalid"
        : dependencyFailures(book, map, now) || isSuspect(book, now) || isStale(book, now)
          ? "stale"
          : playbookState(book, now);
      return {
        id: ref(book.id),
        task: knowledgeRef(templateKey(book.template)),
        state,
        ...counts(book.outcomes),
        steps: book.steps.map((s) => ({ action: stepLabel(s.action), from: pageRef(s.from), to: pageRef(s.to) })),
        evidence: book.outcomes
          .slice(-10)
          .reverse()
          .map((o) => ({ run: o.runId ? knowledgeRef(o.runId) : "", at: o.at, success: o.success === true })),
      };
    });
  const failures = dedupeSummaries(runs)
    .filter((r) => r.app === app && r.usage && r.outcome !== "aborted" && !r.usage.human && !r.usage.uncertain)
    .flatMap((r) =>
      r.usage!.replays.flatMap((replay) => {
        if (!replay.deviationAt && (!replay.attempted || replay.completed === replay.expected)) return [];
        const id = ref(replay.id),
          rev = ref(replay.version);
        const step = replay.deviationAt ?? replay.completed + 1;
        const skill = skills.find(
          (s) => s.id === id && s.rev === rev && (!replay.bundleId || s.bundle === replay.bundleId),
        );
        const book = paths.find((b) => b.id === (skill?.book ?? id));
        const action = skill?.steps[step - 1] ?? book?.steps[step - 1]?.action;
        if (!Number.isSafeInteger(step) || step < 1) return [];
        return [
          {
            id,
            rev,
            step,
            action,
            run: knowledgeRef(r.runId),
            at: Date.parse(r.at),
            recovered: r.outcome === "success" && r.usage!.verification === "passed",
            bundle: replay.bundleId ? ref(replay.bundleId) : undefined,
          },
        ];
      }),
    )
    .sort((a, b) => b.at - a.at);
  const versions = [
    ...new Set(
      [
        ...pages.flatMap((n) => [n.version, ...n.profiles.map((p) => p.appVersion)]),
        ...paths.flatMap((p) => p.versions),
        ...skills.map((s) => s.appVersion),
      ].filter(Boolean),
    ),
  ].sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  const coverage = versions.map((v) => ({
    version: v,
    covered: new Set(paths.filter((p) => p.state === "trusted" && p.versions.includes(v)).map((p) => p.task)).size,
  }));
  return {
    name,
    app,
    scope,
    pages,
    edges,
    paths,
    skills,
    coverage,
    failures,
    tasks: new Set(paths.map((p) => p.task)).size,
    tabs: labels(new AppProfiles(profiles).sectionTabs(app)),
  };
}
export type AppReport = ReturnType<typeof project>;
export interface PhoneKnowledge {
  apps: AppReport[];
  warnings: string[];
}

type PublicRecords = { candidates: BuiltinCandidateRecord[]; signed?: Record<string, BuiltinBundle>; suspended?: string[] };
type DemoRecord = {
  exploration?: boolean;
  id: string;
  app: string;
  navigation: NavigationSample;
  validation?: { at: number; passed: boolean };
};

function readPartition(dir: string, scope: string, now: number, warnings: Set<string>) {
  function read<T>(relative: string, fallback: T): T {
    try {
      let path = dir;
      for (const component of relative.split("/")) {
        path = join(path, component);
        if (!existsSync(path)) return fallback;
        if (lstatSync(path).isSymbolicLink()) throw Error();
      }
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error();
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      warnings.add("部分知识文件过大、损坏或不可读取，统计仅包含已读取的记录。");
      return fallback;
    }
  }
  const { app } = read("scope.json", { app: "" });
  if (typeof app !== "string" || !/^[a-zA-Z][\w]*(?:\.[\w]+)+$/.test(app) || app.length > 200) throw Error();
  const graph = read<GraphSnapshot>("knowledge/" + app + ".graph.json", { app, nodes: [], edges: [] });
  if (graph.app !== app) throw Error();
  const skills: Skill[] = [];
  const usage = read<{ skills: Record<string, SkillUsage> }>("skills/.usage.json", { skills: {} }).skills;
  const skillDir = join(dir, "skills", "skills");
  if (
    existsSync(skillDir) &&
    !lstatSync(join(dir, "skills")).isSymbolicLink() &&
    !lstatSync(skillDir).isSymbolicLink()
  ) {
    for (const entry of readdirSync(skillDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skill = read<SkillRecord | null>("skills/skills/" + entry.name + "/skill.json", null);
      if (!skill || skill.content.app !== app || skill.id !== entry.name) continue;
      const u = usage[skill.id];
      const book = skill.dependency?.playbookId ?? skill.content.notes.match(
        /(?:^|\n)来源流程：(pb-[a-f0-9]{12}|fragment-[a-f0-9]{12,16})(?:\n|$)/,
      )?.[1];
      const state = u && ["active", "archived", "stale", "candidate"].includes(u.state) ? u.state : "unknown";
      skills.push({
        id: ref(skill.id),
        rev: ref(skill.version),
        steps: skill.content.steps.map(stepLabel),
        source: skill.createdBy === "user" ? "手动创建" : skill.createdBy === "maintainer" ? "内置" : "本机学习",
        book: book && ref(book),
        state,
        appVersion: version(u?.verifiedApp),
        at: u?.lastTrialAt,
      });
    }
  }
  const installed = read<PublicRecords>("knowledge/builtin.json", { candidates: [] });
  for (const c of installed.candidates) {
    const bundle = installed.signed?.[c.bundleId];
    const signed = bundle?.candidates.find((s) => s.id === c.id && s.rollbackId === c.rollbackId);
    if (
      !bundle ||
      !signed ||
      signed.kind !== "skill" ||
      (c.app && c.app !== app) ||
      (bundle.manifest && bundle.manifest.appHash !== appHashOf(app))
    )
      continue;
    const fixtures = bundle.fixtures?.filter((f) => (f as { candidateId?: string })?.candidateId === c.id) ?? [];
    if (!bundle.manifest && fixtures.some((f) => (f as { appHash?: string }).appHash !== appHashOf(app))) continue;
    const route = validNavigation(signed.navigation) ? signed.navigation : undefined;
    const expires = Date.parse(bundle.expiresAt);
    const state =
      c.state === "rolled_back"
        ? "withdrawn"
        : installed.suspended?.includes(c.bundleId) ? "suspended"
        : !(expires > now)
          ? "expired"
          : c.state === "promoted"
            ? "active"
            : "candidate";
    skills.push({
      id: ref(c.id),
      rev: ref(c.bundleId),
      bundle: ref(c.bundleId),
      rollback: ref(c.rollbackId),
      source: "公共更新",
      fixtures: fixtures.length,
      verifiedEdges:
        c.navigationGraph?.app === app
          ? c.navigationGraph.edges.filter((e) => !e.invalid && e.outcomes.some((o) => o.success)).length
          : 0,
      state,
      appVersion: version(route?.version),
      steps: (signed.payload as { steps: SkillStep[] }).steps.map(stepLabel),
      route,
      at: c.validation?.at ?? Date.parse(c.installedAt),
      expires,
    });
  }
  for (const d of read<DemoRecord[]>("demonstrations/search.json", [])) {
    if (d.app !== app || !validNavigation(d.navigation)) continue;
    skills.push({
      id: ref(d.id),
      rev: contentVersion(JSON.stringify(d.navigation)),
      route: d.navigation,
      source: d.exploration ? "空闲探索" : "本机示范",
      state: d.validation?.passed ? "active" : "candidate",
      appVersion: d.navigation.version,
      steps: ["点击「搜索」"],
      at: d.validation?.at,
    });
  }
  const ledger = read<{ runs: Record<string, RunSummary> }>("evolution/analysis-ledger.json", { runs: {} });
  return project(
    scope,
    {
      graph,
      skills,
      runs: Object.values(ledger.runs),
      books: read<Playbook[]>("knowledge/playbooks.json", []),
      profiles: read<AppProfile[]>("knowledge/app-profiles.json", []),
    },
    now,
  );
}

export function phoneKnowledge(
  local: boolean,
  settings = process.env.LOOP_SETTINGS || join(homedir(), ".loop", "settings.json"),
  now = Date.now(),
): PhoneKnowledge {
  if (!local) return { apps: [example(now)], warnings: [] };
  const root = join(dirname(settings), "phone-engine");
  const apps: AppReport[] = [];
  const warnings = new Set<string>();
  try {
    if (existsSync(root)) {
      if (lstatSync(root).isSymbolicLink()) throw Error();
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
        try {
          apps.push(readPartition(join(root, entry.name), knowledgeRef(entry.name), now, warnings));
        } catch {
          warnings.add("部分分区的应用清单或页面图异常，已跳过。");
        }
      }
    }
  } catch {
    warnings.add("无法读取本机手机知识目录。");
  }
  return {
    apps: apps.sort((a, b) => b.failures.length - a.failures.length || a.app.localeCompare(b.app)),
    warnings: [...warnings],
  };
}

function example(now: number) {
  const app = "com.xingin.xhs",
    v = "9.49.0";
  const a = "45662bf574e181bd",
    b = "4b38d349a9c59ff4";
  const navigation: NavigationSample = {
    operation: "open_search",
    version: v,
    language: "zh",
    label: "desc",
    from: {
      skeleton: "page-" + a,
      anchors: ["首页", "搜索"],
      containers: ["main"],
      layout: "portrait",
      input: false,
      dynamic: false,
    },
    to: {
      skeleton: "page-" + b,
      anchors: ["搜索历史"],
      containers: [],
      layout: "portrait",
      input: true,
      dynamic: false,
    },
  };
  const outcomes = [1, 2, 3].map((i) => ({
    success: true,
    runId: "fixture-" + i,
    at: now - i * 60_000,
    appVersion: v,
    source: "exploration" as const,
  }));
  const nodes = [a, b].map((fp, i) => ({
    id: fp,
    name: "",
    kind: null,
    fingerprints: [fp],
    deepLink: null,
    isHome: !i,
    invalid: false,
    annotations: [],
    lastVerifiedVersion: v,
    profiles: [
      {
        id: fp,
        version: fp,
        features: i ? navigation.to : navigation.from,
        environment: { version: v, locale: "zh-CN" },
        evidence: outcomes,
      },
    ],
  }));
  const step = { from: a, to: b, action: { primitive: "act.tap", args: {}, target: { content_desc: "搜索" } } };
  const book = { app, id: "pb-111111111111", template: "搜索“{参数}”", steps: [step], outcomes, invalid: false };
  const id = "cloud.flow.111111111111",
    rev = "bnd-1111111111111111";
  const runs: RunSummary[] = [
    {
      runId: "demo-deviation",
      app,
      scopeKey: "",
      mode: "execution",
      playbookId: null,
      outcome: "success",
      failureTag: null,
      modelCalls: 2,
      modelTimeouts: 0,
      actionCount: 2,
      actionFailures: 1,
      guardBlocks: 0,
      cost: 0,
      steps: 2,
      changedActions: 1,
      assistance: { security: 0, knowledge: 0, clarify: 0 },
      at: new Date(now).toISOString(),
      usage: {
        durationMs: 920,
        screenshots: 0,
        decisionCalls: 1,
        reviewCalls: 1,
        retries: 0,
        tokens: { input: 0, output: 0 },
        missingCost: true,
        verification: "passed",
        human: false,
        uncertain: false,
        replays: [
          {
            kind: "skill",
            id,
            version: rev,
            bundleId: rev,
            recommended: false,
            attempted: 1,
            completed: 0,
            expected: 1,
            deviationAt: 1,
            independent: false,
          },
        ],
      },
    },
  ];
  const baseline = structuredClone(navigation);
  baseline.version = "9.48.0";
  baseline.from.anchors = ["搜索"];
  baseline.label = "text";
  const skill = { id, source: "公共更新", steps: ["点击「搜索」"], fixtures: 2, expires: now + 86400000 };
  return project(
    "示例",
    {
      graph: {
        app,
        nodes,
        edges: [{ ...step, id: "e-search", invalid: false, negatives: [], outcomes, lastVerifiedVersion: v }],
      },
      profiles: [],
      books: [book],
      runs,
      skills: [
        { ...skill, rev, bundle: rev, state: "candidate", appVersion: v, route: navigation, at: now },
        {
          ...skill,
          rev: "bnd-0000000000000000",
          bundle: "bnd-0000000000000000",
          state: "active",
          appVersion: baseline.version,
          verifiedEdges: 1,
          route: baseline,
          at: now - 86400000,
        },
        {
          id: "demo-skill",
          rev: "v-000000000000",
          source: "本机学习",
          steps: ["点击「搜索」"],
          state: "active",
          appVersion: v,
          book: book.id,
        },
      ],
    },
    now,
  );
}
