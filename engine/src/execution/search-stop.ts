import type { Observation, PlannedAction } from "./loop.ts";
import type { TrailStep } from "./completion-criteria.ts";
import { resolveLocator } from "./locator.ts";
import { profileSearchMismatch } from "./search-tap.ts";
import { isCaptureScreen } from "../shared/screen-privacy.ts";

const apps = { 抖音: "com.ss.android.ugc.aweme", 小红书: "com.xingin.xhs" };
export interface SearchStop {
  app: string;
  keyword: string;
  requireInput: boolean;
}

/** Only recognize a complete request to search and stop. A quoted keyword may contain verbs. */
export function searchStop(text: string, app: string | undefined): SearchStop | undefined {
  const match = /^(?:请)?(?:帮我)?(?:打开|在|去)?(抖音|小红书)[，, ]*(?:在)?(搜索框(?:里|中|内)?(?:输入|键入)|搜索|搜一下|搜|查找)\s*(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,30}))(.*)$/u.exec(text.trim().replace(/[。！!]+$/u, ""));
  if (!match || !app || app !== apps[match[1] as keyof typeof apps]) return;
  const keyword = match[3] ?? match[4] ?? match[5] ?? match[6]!;
  if (!keyword.trim() || keyword.trim() !== keyword || [...keyword].length > 100 || /[\x00-\x1f\x7f]|:\/\/|xhslink\.com|xiaohongshu\.com/i.test(keyword)) return;
  if (match[6] && /再|然后|接着|并|不要|别|打开|点|关注|收藏|读|发给|发送|转发|评论|前[一二三四五六七八九十\d]|整理|总结|搜|停在|进去|看|切换|返回|吗|呢|能否|如何|怎么|一下$/.test(keyword)) return;
  const requireInput = match[2]!.startsWith("搜索框");
  let suffix = match[7]!.trim();
  if (requireInput) {
    if (!/^并搜索/.test(suffix)) return;
    suffix = suffix.slice(3);
  }
  suffix = suffix.replaceAll("「" + keyword + "」的搜索结果页", "搜索结果页");
  if (suffix && !/^[，,]\s*(?:最后)?(?:让手机)?停在搜索结果页(?:[，,]不要点开任何(?:视频|笔记))?$/u.test(suffix)) return;
  return { app, keyword, requireInput };
}

function searchPage(obs: Observation, goal: SearchStop) {
  return obs.package === goal.app && obs.activity?.endsWith(goal.app === apps.抖音 ? ".SearchResultActivity" : ".GlobalSearchActivity") &&
    !obs.popup && !obs.popupDismiss && !obs.screenOnly && !isCaptureScreen(obs) && !!obs.fingerprint && !!obs.screen;
}

/** A matching suggestion, history item or empty tab strip is not a result page. */
export function hasSearchResults(obs: Observation, goal: SearchStop): boolean {
  if (!searchPage(obs, goal)) return false;
  const douyin = goal.app === apps.抖音;
  const height = obs.screen!.height;
  const nodes = obs.elements?.filter(e => !e.labelFromChildren && e.enabled !== false && e.bounds[1] >= 0) ?? [];
  const fields = nodes.filter(e => e.editable === douyin && e.text === goal.keyword && e.bounds[1] < height / 5);
  if (fields.length !== 1 || (obs.inputFocused && (!douyin || obs.composerText !== goal.keyword))) return false;
  const tabs = nodes.filter(e => e.text === "综合" && e.selected && e.bounds[1] >= fields[0]!.bounds[3] && e.bounds[1] < height / 4);
  if (tabs.length !== 1) return false;
  if (obs.rankedScreen?.kind === (douyin ? "视频" : "笔记") && obs.rankedScreen.rows.some(r => !!r.title)) return true;
  // 综合页有时是单列大卡。只证明页面已到达，不把评论或推荐拼成有序清单。
  if (!douyin) return false;
  const author = nodes.find(e => e.resourceId?.endsWith("/tv_user_name") && e.text && e.bounds[1] >= tabs[0]!.bounds[3]);
  return !!author && nodes.some(e => e.resourceId?.endsWith("/tv_desc") && !!e.text &&
    e.bounds[1] >= author.bounds[3] && e.bounds[2] - e.bounds[0] > obs.screen!.width / 2);
}

/** After editing, the previous cards can persist underneath the new keyword. */
function searchProgress(goal: SearchStop, trail: TrailStep[]) {
  let edited = false;
  let typed = false;
  let submitted = false;
  for (const step of trail) {
    if (!step.ok) continue;
    if (step.primitive === "act.input" || step.primitive === "act.clear_input") {
      edited = true;
      typed = step.primitive === "act.input" && step.args.text === goal.keyword;
      submitted = false;
    } else if (step.primitive === "act.deeplink" && step.args.destination === "search_results") {
      typed = false;
      submitted = step.args.keyword === goal.keyword;
    } else if (step.primitive === "act.tap" && step.label === goal.keyword && !goal.requireInput) {
      // A history suggestion can submit the exact keyword without typing.
      submitted = true;
    } else if (step.args.searchSubmit || (typed && ((step.primitive === "act.tap" && step.label === "搜索") ||
        (step.primitive === "act.key" && step.args.key === "ENTER")))) {
      submitted = true;
    }
  }
  return { edited, typed, submitted };
}

export function searchComplete(goal: SearchStop, obs: Observation, trail: TrailStep[]): boolean {
  if (!hasSearchResults(obs, goal)) return false;
  const { edited, typed, submitted } = searchProgress(goal, trail);
  return goal.requireInput ? typed && submitted : !edited || submitted;
}

/** Derive the next step from live controls. Yield to the normal planner on any mismatch. */
export function searchStep(goal: SearchStop, obs: Observation, trail: TrailStep[], direct: boolean): PlannedAction | undefined {
  if (!obs.screen || !obs.fingerprint || obs.popup || obs.popupDismiss || obs.screenOnly || isCaptureScreen(obs) || obs.package !== goal.app) return;
  const nodes = obs.elements ?? [];
  const last = trail.at(-1);
  const simple = (primitive: string, args: Record<string, unknown>): PlannedAction => ({
    primitive, args, channel: "L0", target: null, targetKey: null, inverse: null,
  });
  const { submitted, typed } = searchProgress(goal, trail);
  if (submitted || (last && !last.ok && last.primitive !== "act.deeplink")) return;
  if (trail.some(s => s.ok && !["act.launch", "act.wait", "act.deeplink", "act.input", "act.clear_input"].includes(s.primitive)
    && !(s.primitive === "act.tap" && s.label === "搜索"))) return;
  const field = nodes.filter(e => e.editable && e.focused && e.enabled !== false && e.bounds[1] < obs.screen!.height / 5);
  if (searchPage(obs, goal) && obs.inputFocused && field.length === 1 && !obs.rankedScreen) {
    if (obs.composerText === "" && !trail.some(s => s.primitive === "act.input")) return simple("act.input", { text: goal.keyword });
    if (obs.composerText !== goal.keyword || (goal.requireInput && !typed)) return;
    const button = resolveLocator(nodes, { text: "搜索" });
    if ("reason" in button || button.bounds[0] < field[0]!.bounds[2] || button.bounds[1] >= field[0]!.bounds[3] || button.bounds[3] <= field[0]!.bounds[1]) return;
    return { ...simple("act.tap", { searchSubmit: true }), channel: "L1", target: button };
  }
  if (obs.inputFocused || trail.some(s => !["act.launch", "act.wait", "act.deeplink"].includes(s.primitive))) return;
  if (direct && !goal.requireInput && !trail.some(s => s.primitive === "act.deeplink")) {
    const destination = goal.app === apps.抖音 ? { destination: "search_results", keyword: goal.keyword } : { destination: "search" };
    return simple("act.deeplink", { package: goal.app, ...destination });
  }
  if (goal.app !== apps.小红书 || !obs.activity?.endsWith(".IndexActivityV2") || profileSearchMismatch(obs, "搜索")) return;
  const entry = resolveLocator(nodes, { content_desc: "搜索" });
  if ("reason" in entry || entry.bounds[1] > obs.screen.height / 5 || !nodes.some(e => e.desc === "搜索" && e.clickable)) return;
  return { ...simple("act.tap", { searchEntry: true }), channel: "L1", target: entry };
}
