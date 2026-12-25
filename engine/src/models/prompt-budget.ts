import type { ScreenElement } from "../execution/loop.ts";

/**
 * 规划提示词的上下文预算（P5，对照 Hermes 的上下文裁剪，见规格卡 4）。
 * 预算按字符计（中文 1 字约 0.8~1 token，保守取整）；裁剪一律结构化、确定性，不额外调模型：
 * 先把最占地方的屏幕元素按重要度裁剪（保留原下标），再收窄列表与历史，任务/子目标/反馈永远保留。
 */

export const DEFAULT_PROMPT_BUDGET_CHARS = 12000;
export const DEFAULT_ELEMENTS_CHARS = 4200;
export const DEFAULT_SEEN_CHARS = 1600;
export const DEFAULT_LIST_CHARS = 2200;

const MAX_LABEL = 40;

export function clipLabel(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > MAX_LABEL ? `${t.slice(0, MAX_LABEL)}…` : t;
}

function elementLine(e: ScreenElement, i: number): string {
  const bits = [`[${i}]`];
  if (e.text) bits.push(`文字「${clipLabel(e.text)}」`);
  if (e.desc && e.desc !== e.text) bits.push(`描述「${clipLabel(e.desc)}」`);
  if (e.editable) bits.push("输入框");
  if (e.scrollable) bits.push("可滚动容器");
  if (e.longClickable) bits.push("可长按");
  if (e.resourceId) bits.push(`id=${clipLabel(e.resourceId)}`);
  if (e.focused) bits.push("焦点");
  if (e.checked !== undefined) bits.push(e.checked ? "开关：开" : "开关：关");
  if (e.selected) bits.push("已选中");
  if (e.enabled === false) bits.push("已禁用，点了没用");
  else if (e.clickable) bits.push("可点");
  bits.push(`(${e.bounds.join(",")})`);
  return bits.join(" ");
}

export function describeElements(elements: readonly ScreenElement[]): string {
  return elements.map((e, i) => elementLine(e, i)).join("\n");
}

function elementPriority(e: ScreenElement): number {
  let p = 0;
  if (e.text) p += 4;
  if (e.desc) p += 3;
  if (e.editable) p += 4;
  if (e.focused) p += 3;
  if (e.scrollable) p += 9;
  if (e.clickable) p += 2;
  if (e.enabled === false) p += 1;
  if (e.checked !== undefined || e.selected) p += 2;
  return p;
}

/** 按字符预算裁剪元素列表：保留原下标；优先保留有文字/描述、可点、输入框、启用的；按原顺序输出。 */
export function describeElementsBudget(elements: readonly ScreenElement[], maxChars: number): string {
  if (elements.length === 0) return "";
  const full = describeElements(elements);
  if (full.length <= maxChars) return full;
  if (maxChars <= 0) return `（共 ${elements.length} 个屏幕元素，按上下文预算省略）`;
  const lines = elements.map((e, i) => ({ i, e, line: elementLine(e, i), p: elementPriority(e) }));
  lines.sort((a, b) => b.p - a.p || a.i - b.i);
  const picked: typeof lines = [];
  let used = 0;
  for (const x of lines) {
    if (used + x.line.length + 1 > maxChars) continue;
    picked.push(x);
    used += x.line.length + 1;
  }
  picked.sort((a, b) => a.i - b.i);
  const note = `（共 ${elements.length} 个元素，预算内列出 ${picked.length} 个，其余 ${elements.length - picked.length} 个已省略）`;
  return picked.length === 0 ? note : `${picked.map((x) => x.line).join("\n")}\n${note}`;
}

/** 按字符预算拼接多段文本：从前往后装到装不下，末尾注明总数与省略数。 */
export function budgetJoin(parts: readonly string[], sep: string, maxChars: number): { text: string; omitted: number } {
  const total = parts.length;
  if (total === 0) return { text: "", omitted: 0 };
  let used = 0;
  const kept: string[] = [];
  for (const part of parts) {
    const cost = (kept.length > 0 ? sep.length : 0) + part.length;
    if (used + cost > maxChars) break;
    kept.push(part);
    used += cost;
  }
  const omitted = total - kept.length;
  if (omitted === 0) return { text: kept.join(sep), omitted };
  const note = `…（共 ${total} 条，已省略 ${omitted} 条）`;
  return { text: kept.length === 0 ? note : `${kept.join(sep)}${sep}${note}`, omitted };
}
