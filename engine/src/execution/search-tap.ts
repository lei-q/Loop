import type { Observation } from "./loop.ts";

/** Home and profile share IndexActivityV2 and both have a button named 搜索. */
export function profileSearchMismatch(obs: Observation, goal: string): boolean {
  if (obs.package !== "com.xingin.xhs" || !obs.activity?.endsWith(".IndexActivityV2") || !obs.screen) return false;
  const action = goal.split("\n")[0]!.replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "…");
  if (!/搜|查找/.test(action) || /个人|主页|我的|收藏|搜自己的|本页|当前页/.test(action)) return false;
  const bottom = obs.screen.height * 0.85;
  return !!obs.elements?.some(e => e.selected && e.bounds[1] >= bottom && (e.text === "我" || e.desc === "我"));
}

export const SEARCH_TAP_FEEDBACK = "搜索框旁的无标签按钮可能打开扫码，不是清除。要聚焦请点输入框本身；已经聚焦时用 clear 或 input，提交搜索请点文字「搜索」。";

/** Search cards can be clipped behind the sticky header while retaining their
 * full clickable rectangles. Tapping the card center then changes tabs. */
export function coveredNoteCard(obs: Observation, bounds: [number, number, number, number]): boolean {
  if (obs.package !== "com.xingin.xhs" || !obs.activity?.endsWith(".GlobalSearchActivity") ||
      !obs.screen || obs.rankedScreen?.kind !== "笔记") return false;
  const { width: screenWidth, height } = obs.screen;
  const [left, top, right, bottom] = bounds;
  const width = right - left;
  if (width < screenWidth * 0.4 || width > screenWidth * 0.55) return false;
  const center = (top + bottom) / 2;
  return !!obs.elements?.some(e => e.scrollable && e.bounds[1] < height / 5 &&
    e.bounds[2] - e.bounds[0] > screenWidth * 0.65 && e.bounds[3] < height / 4 && center < e.bounds[3]);
}

/** 按实际落点判断，不能相信规划方给坐标起的名字。保留明确标注的清空按钮。 */
export function unsafeSearchTap(obs: Observation, x: number, y: number): boolean {
  if (obs.package !== "com.ss.android.ugc.aweme") return false;
  const elements = obs.elements ?? [];
  const onLine = elements.filter(({ bounds: [, t, , b] }) => t <= y && y < b);
  const search = onLine.find((e) => (e.text === "搜索" || e.desc === "搜索") && x < e.bounds[0]);
  if (!search) return false;
  // 输入框比同排按钮矮，按两者的纵向交集识别这一行，覆盖按钮上下边缘。
  const input = elements.find((e) => e.editable && e.bounds[2] <= x && e.bounds[1] < search.bounds[3] && e.bounds[3] > search.bounds[1]);
  if (!input) return false;
  return !onLine.some((e) => e.clickable && e.bounds[0] <= x && x < e.bounds[2] && /^(清空|清除)(?:按钮)?$/.test(e.desc || e.text));
}
