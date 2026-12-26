import { join } from "node:path";
import { Perception } from "../device/perception.ts";
import { parseUiTreeSafe } from "../device/ui-tree.ts";
import type { Observation } from "../execution/loop.ts";
import { pageFeatures } from "../execution/page-features.ts";
import type { PageIndex } from "../execution/knowledge-adapters.ts";
import { validNavigation, type NavigationSample } from "../feedback/navigation-sample.ts";
import type { SkillTrial } from "../feedback/skill-trial.ts";
import { readJson, readSnapshot, withSnapshot } from "../knowledge/persistence.ts";
import { contentVersion } from "../skills/skill-port.ts";
import type { AppEnvironment } from "../shared/page-features.ts";

export interface DemonstratedSearch extends AppEnvironment {
  exploration?: boolean;
  app: string;
  from: { activity: string; treeXml: string };
  to: { activity: string; treeXml: string };
}

interface Example {
  exploration?: boolean;
  id: string;
  app: string;
  navigation: NavigationSample;
  recordedAt: number;
  validation?: { at: number; runId: string; passed: boolean };
}

const file = "search.json";
function identity(app: string, navigation: NavigationSample) {
  return "fix.demo." + contentVersion(JSON.stringify([app, navigation])).slice(2);
}

function examples(dir: string): Example[] {
  return readJson<Example[]>(join(dir, file), []).filter(e => e && validNavigation(e.navigation) && e.id === identity(e.app, e.navigation));
}

/** 当前页面只允许一个可点击的同名搜索入口，排除已输入、弹窗和非首页。 */
export function exploreTarget(obs: Observation) {
  if (obs.package !== "com.xingin.xhs" || !obs.activity?.endsWith(".IndexActivityV2") ||
      obs.inputFocused || obs.composerText || obs.popup || obs.popupDismiss || obs.captureBlocked ||
      obs.elements?.some(e => e.editable)) return null;
  const targets = obs.elements?.filter(e => e.text === "搜索" || e.desc === "搜索");
  const target = targets?.[0];
  if (!target?.clickable || target.enabled === false || target.labelFromChildren || target.checked !== undefined ||
      targets?.length !== 1 || (target.text && target.text !== "搜索") || (target.desc && target.desc !== "搜索")) return null;
  return target.text ? { text: "搜索", bounds: target.bounds } : { content_desc: "搜索", bounds: target.bounds };
}

/** 示范原始帧只在本地离线进程中解析，候选持久化只保留受控特征。 */
export function saveDemonstratedSearch(dataDir: string, input: DemonstratedSearch, now: number): string {
  const { app, version, locale } = input;
  const scope = readJson<{ app?: string }>(join(dataDir, "scope.json"), {});
  if (scope.app !== app || !["com.xingin.xhs", "com.ss.android.ugc.aweme"].includes(app)) throw Error("示范与应用分区不符");
  const read = (frame: DemonstratedSearch["from"]) => {
    const nodes = parseUiTreeSafe(frame.treeXml);
    if (nodes[0]?.packageName !== app || nodes.some(n => n.password || (n.packageName && n.packageName !== app))) {
      throw Error("示范页面与目标应用不符或含敏感输入框");
    }
    return new Perception().observe({ ...frame, pkg: app, png: null, screen: null });
  };
  const start = read(input.from), end = read(input.to);
  if (input.exploration && (!exploreTarget(start) || !end.activity?.endsWith(".GlobalSearchActivity") ||
      end.popup || end.popupDismiss || end.captureBlocked)) throw Error("未能确认首页到搜索页的变化");
  const targets = start.elements?.filter(e => e.text === "搜索" || e.desc === "搜索");
  const target = targets?.[0];
  if (!target?.clickable || target.labelFromChildren || target.enabled === false || target.checked !== undefined ||
      targets?.length !== 1 || (target.text && target.text !== "搜索") || (target.desc && target.desc !== "搜索") ||
      !end.inputFocused || end.composerText || end.elements?.filter(e => e.focused && e.editable).length !== 1) {
    throw Error("请从唯一搜索入口进入空白搜索框后再保存");
  }
  const navigation = { operation: "open_search", version, language: locale.split(/[-_]/)[0], label: target.text ? "text" : "desc",
    from: { ...pageFeatures(start), skeleton: "page-" + start.fingerprint },
    to: { ...pageFeatures(end), skeleton: "page-" + end.fingerprint } };
  if (!validNavigation(navigation)) throw Error("示范缺少可核对的起点和落点");
  const id = identity(app, navigation);
  const dir = join(dataDir, "demonstrations");
  withSnapshot(dir, writes => {
    const rows = examples(dir);
    const same = rows.find(r => r.id === id);
    if (same) {
      if (input.exploration || !same.exploration) return;
      delete same.exploration;
      same.recordedAt = now;
    } else {
      rows.push({ id, app, navigation, recordedAt: now, ...(input.exploration ? { exploration: true } : {}) });
    }
    writes.set(file, JSON.stringify(rows));
  });
  return id;
}

export function demonstratedSearches(dataDir: string, app: string, env: AppEnvironment, now: number): SkillTrial[] {
  const dir = join(dataDir, "demonstrations");
  let rows: Example[];
  try {
    if (readJson<{ app?: string }>(join(dataDir, "scope.json"), {}).app !== app) return [];
    rows = readSnapshot(dir, () => examples(dir));
  } catch {
    return [];
  }
  return rows.filter(e => e.app === app && e.navigation.version === env.version &&
    e.navigation.language === env.locale.split(/[-_]/)[0]).map(({ id, navigation, validation, exploration }) => {
    const from = navigation.from.skeleton, to = navigation.to.skeleton;
    const target = navigation.label === "text" ? { text: "搜索" } : { content_desc: "搜索" };
    const step = { from, to, primitive: "act.tap", target };
    const version = contentVersion(JSON.stringify(navigation));
    const pages: PageIndex = { lookup(pkg, fingerprint) {
      const nodeId = "page-" + fingerprint;
      return pkg === app && (nodeId === from || nodeId === to)
        ? { nodeId, name: nodeId === from ? "搜索入口" : "搜索页", kind: null, matchedBy: "exact" } : null;
    } };
    return { local: true, exploration, navigation, pages, ready: validation?.passed === true && !!validation.runId && Number.isSafeInteger(validation.at), checkedAt: validation?.at,
      bundleId: version, expires: now + 600_000,
      skill: { id, version, content: { app, name: "打开搜索入口", description: exploration ? "空闲探索" : "本机示范", notes: "", steps: [step] } },
      playbook: { id, app, template: "进入搜索页", invalid: false, outcomes: [],
        steps: [{ from, to, action: { primitive: "act.tap", args: {}, target } }] } };
  });
}

export function recordDemonstrationTrial(dataDir: string, id: string, runId: string, passed: boolean, at: number): boolean {
  const dir = join(dataDir, "demonstrations");
  return withSnapshot(dir, writes => {
    const rows = examples(dir);
    const row = rows.find(r => r.id === id);
    if (!row || (row.validation && (row.validation.at > at || row.validation.runId === runId))) return false;
    row.validation = { at, runId, passed };
    writes.set(file, JSON.stringify(rows));
    return passed;
  });
}
