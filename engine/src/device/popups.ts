/**
 * 挡路的弹窗：系统权限框、广告、更新提示、新手引导。
 *
 * 为什么放在引擎里：宿主有 `popups.rs`，但那是宿主的兜底；引擎在宿主之前就要做判断（D1 分层），
 * 而且真机上「权限框一出现，模型就在那里连续几步点不动」是实打实的浪费。
 * 这里是一张固定词表加几条硬性约束，不经过模型。
 *
 * 策略（与宿主同构，不互相调用）：
 * - 系统权限弹窗（权限控制器、厂商安全中心）放行：「始终允许 / 允许 / 仅在使用中允许 / 仅限这一次 / 确定」。
 *   只在系统包下才认，App 里一个叫「允许」的按钮不是权限框。
 * - 广告 / 更新提示 / 引导：「跳过 / 关闭 / 以后再说 / 我知道了 …」。
 *   这一类只在一步没做成之后才用（`generic`），避免信息流里的同名文字被误点。
 *
 * 防误点：
 * - 按钮文字必须整词相等（「如何关闭推送通知」不是「关闭」）；「跳过 3」这种倒计时单独放行，且总长不超过 8。
 * - 按钮必须小（面积不到屏幕的 1/5）。
 * - 提交词（`avoid`）所在的按钮永不点：弹窗不值得冒一次提交的风险。
 */

import { center, type UiNode } from "./ui-tree.ts";

export interface PopupHit {
  x: number;
  y: number;
  /** 命中并要点的那个按钮的文字。 */
  button: string;
  /** 判定理由，写进轨迹。 */
  why: string;
}

export interface PopupOptions {
  /** false：只认系统权限弹窗（任何一步都安全）；默认 true，额外关广告与更新提示（只在一步没做成之后用）。 */
  generic?: boolean;
  /** 提交词的按钮永不点（如任务里声明了「我知道了」其实是提交）。 */
  avoid?: readonly string[];
}

/** 系统弹窗所在的包（权限控制器、安装器、厂商安全中心）。 */
export const SYSTEM_PACKAGES: ReadonlySet<string> = new Set([
  "android",
  "com.android.permissioncontroller",
  "com.google.android.permissioncontroller",
  "com.android.packageinstaller",
  "com.google.android.packageinstaller",
  "com.samsung.android.permissioncontroller",
  "com.android.systemui",
  "com.miui.securitycenter",
  "com.lbe.security.miui",
  "com.huawei.systemmanager",
  "com.hihonor.systemmanager",
  "com.coloros.safecenter",
  "com.oplus.safecenter",
  "com.vivo.permissionmanager",
  "com.iqoo.secure",
  "com.meizu.safe",
]);

/** 系统弹窗上的按钮，越是放行越靠前。「等待」能把「应用无响应」框挡回去，别让系统杀掉 App。 */
export const SYSTEM_ALLOW: readonly string[] = [
  "始终允许", "允许", "仅在使用中允许", "仅在使用该应用时允许", "使用应用时允许", "使用时允许",
  // 一次性授权要排在最后：它下次还会再弹，能持久就持久（真机 Android 15 录音框的文案是「仅在使用该应用时允许」）
  "仅限这一次", "本次运行允许", "等待", "确定",
  "Allow", "While using the app", "Only this time", "Wait", "OK",
];

/** App 内关掉广告 / 更新提示 / 引导的按钮。 */
export const DISMISS: readonly string[] = [
  "跳过", "跳过广告", "关闭", "以后再说", "下次再说", "稍后再说", "稍后", "暂不更新", "暂不", "暂不开启",
  "我知道了", "知道了", "不再提醒", "残忍拒绝", "取消更新", "Skip", "Close", "Not now", "Later",
];

function area(b: [number, number, number, number] | null): number {
  return b ? Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]) : 0;
}

/** 屏幕面积：取面积最大的控件（一般就是根节点）。 */
function screenArea(nodes: readonly UiNode[]): number {
  let max = 0;
  for (const n of nodes) max = Math.max(max, area(n.bounds));
  return max;
}

/** 小按钮：面积不为零，且不到屏幕的 1/5（信息流卡片、整块容器都不算）。 */
function small(n: UiNode, screen: number): boolean {
  const a = area(n.bounds);
  return a > 0 && a * 5 < Math.max(screen, 1);
}

function labels(n: UiNode): [string, string] {
  return [n.text.trim(), n.contentDesc.trim()];
}

/** 文字是 `word`，或是「跳过 3」这种以它开头的倒计时。 */
function matches(n: UiNode, word: string, exactOnly: boolean): boolean {
  const [t, d] = labels(n);
  if (t === word || d === word) return true;
  if (exactOnly || !word.startsWith("跳过")) return false;
  const len = Math.max([...t].length, [...d].length);
  return len <= 8 && (t.startsWith(word) || d.startsWith(word));
}

function isAvoided(n: UiNode, avoid: readonly string[]): boolean {
  const [t, d] = labels(n);
  return avoid.some((w) => t === w || d === w);
}

/**
 * 要点哪里：文字常在不可点的子控件里，往上找最近的可点祖先；祖先大得离谱（整屏容器）就退回文字自己的中心。
 */
function pointOf(nodes: readonly UiNode[], n: UiNode, screen: number): [number, number] | null {
  let p = n.parent;
  while (p >= 0) {
    const a = nodes[p]!;
    if (!a.bounds) break;
    if (a.clickable) {
      const ar = area(a.bounds);
      if (ar > 0 && ar * 3 < Math.max(screen, 1)) return center(a.bounds);
      break;
    }
    p = a.parent;
  }
  return n.bounds ? center(n.bounds) : null;
}

/** 屏幕上第一个文字为 `word`、又小又能点的按钮。 */
function button(
  nodes: readonly UiNode[],
  word: string,
  screen: number,
  exactOnly: boolean,
  avoid: readonly string[],
): { n: UiNode; x: number; y: number } | null {
  const panelClose = !exactOnly && word === "关闭" ? commentPanel(nodes, nodes[0]?.packageName ?? "")?.close : undefined;
  for (const n of nodes) {
    if (n === panelClose || n.enabled === false || !small(n, screen) || isAvoided(n, avoid)) continue;
    if (!matches(n, word, exactOnly)) continue;
    const p = pointOf(nodes, n, screen);
    if (p) return { n, x: p[0], y: p[1] };
  }
  return null;
}

/** 与宿主同步核对评论标题、列表、底部空输入框和面板自身的关闭键。 */
export function commentPanel(nodes: readonly UiNode[], pkg: string) {
  const screen = nodes[0]?.bounds;
  if (pkg !== "com.ss.android.ugc.aweme" || !screen || nodes[0]?.packageName !== pkg ||
      nodes.some(n => n.password || (n.packageName && n.packageName !== pkg))) return;
  const width = screen[2] - screen[0], height = screen[3] - screen[1];
  const lists = nodes.filter(n => n.packageName === pkg && n.enabled !== false && n.resourceId && n.bounds &&
    n.className.endsWith("RecyclerView") && n.bounds[2]-n.bounds[0] > width*0.75 &&
    n.bounds[1] > height/5 && n.bounds[3]-n.bounds[1] > height/4);
  const list = lists[0];
  if (lists.length !== 1 || !list?.bounds) return;
  const fields = nodes.filter(n => n.className.endsWith("EditText") && n.bounds);
  const field = fields[0];
  if (fields.length !== 1 || !field?.bounds || field.packageName !== pkg || field.enabled === false || field.focused || field.text || field.bounds[1] < list.bounds[3]) return;
  const title = nodes.find(n => n.packageName === pkg && n.bounds && n.bounds[3] <= list.bounds![1] && /^评论\s*[0-9][0-9.万]*$/.test(n.text));
  if (!title?.bounds) return;
  const close = nodes.filter(n => n.packageName === pkg && n.enabled !== false && n.clickable && n.bounds &&
    n.resourceId.endsWith(":id/back_btn") && n.contentDesc === "关闭" && n.bounds[3] <= title.bounds![1] && n.bounds[0] > width*0.75);
  if (close.length === 1) return {list, close:close[0]!};
}

/**
 * 屏幕上有没有挡路的弹窗，以及要点的按钮。
 * `foreground` 是前台包名（可能为空）；`generic` 默认 true。
 */
export function findPopup(nodes: readonly UiNode[], foreground: string, opts: PopupOptions = {}): PopupHit | null {
  if (nodes.length === 0) return null;
  const screen = screenArea(nodes);
  const avoid = opts.avoid ?? [];

  // 1. 系统权限框：只有它所在的包才认「允许」，App 里的同名按钮不动。
  const sysPkg = SYSTEM_PACKAGES.has(foreground)
    ? foreground
    : nodes.find((n) => SYSTEM_PACKAGES.has(n.packageName))?.packageName;
  if (sysPkg !== undefined) {
    for (const word of SYSTEM_ALLOW) {
      const hit = button(nodes, word, screen, true, avoid);
      if (hit && (SYSTEM_PACKAGES.has(hit.n.packageName) || foreground === sysPkg)) {
        return { x: hit.x, y: hit.y, button: word, why: `系统弹窗（${sysPkg}）` };
      }
    }
  }

  // 2. 广告 / 更新提示 / 引导：只在一步没做成之后才碰。
  if (opts.generic === false) return null;
  for (const word of DISMISS) {
    const hit = button(nodes, word, screen, false, avoid);
    if (hit) return { x: hit.x, y: hit.y, button: word, why: "弹窗 / 广告" };
  }
  return null;
}
