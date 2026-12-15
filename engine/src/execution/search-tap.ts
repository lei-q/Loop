import type { Observation } from "./loop.ts";

export const SEARCH_TAP_FEEDBACK = "搜索框旁的无标签按钮可能打开扫码，不是清除。要聚焦请点输入框本身；已经聚焦时用 clear 或 input，提交搜索请点文字「搜索」。";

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
