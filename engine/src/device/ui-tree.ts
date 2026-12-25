import type { Locator } from "../shared/protocol.ts";
import { createHash } from "node:crypto";
import { sketchOf } from "../shared/skeleton.ts";

/** uiautomator dump 中的一个控件。 */
export interface UiNode {
  depth: number;
  /** 父控件在列表中的下标；根为 -1。 */
  parent: number;
  className: string;
  resourceId: string;
  text: string;
  contentDesc: string;
  packageName: string;
  clickable: boolean;
  focused: boolean;
  password: boolean;
  bounds: [number, number, number, number] | null;
  /** 可滚动的容器（列表）；旧的测试数据没有这个字段。 */
  scrollable?: boolean;
  longClickable?: boolean;
  /** 开关：能不能切换、当前是开还是关（真机：模型本来只能从截图猜）。 */
  checkable?: boolean;
  checked?: boolean;
  /** 能不能点（真机：简介清空后“保存”是禁用的，模型不知道，反复点）。 */
  enabled?: boolean;
  /** 选中态（页签、排序方式、单选行）。 */
  selected?: boolean;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
    if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

function attrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/([\w-]+)="([^"]*)"/g)) out[m[1]!] = decode(m[2]!);
  return out;
}

function parseBounds(s: string | undefined): UiNode["bounds"] {
  const m = s?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
}

/** 解析失败时返回空数组：动画进行中控件树可能不完整，不能因此中断观察。 */
export function parseUiTreeSafe(xml: string): UiNode[] {
  try {
    return parseUiTree(xml);
  } catch {
    return [];
  }
}

/** 解析 uiautomator dump 的 XML（不依赖外部包，只识别 node 元素）。 */
export function parseUiTree(xml: string): UiNode[] {
  if (!xml.includes("<hierarchy")) throw new Error("不是 uiautomator 的控件树");
  const nodes: UiNode[] = [];
  const open: number[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)(\/?)>|<\/node>/g)) {
    if (m[0] === "</node>") {
      open.pop();
      continue;
    }
    const a = attrs(m[1] ?? "");
    nodes.push({
      depth: open.length,
      parent: open.at(-1) ?? -1,
      className: a["class"] ?? "",
      resourceId: a["resource-id"] ?? "",
      text: a["text"] ?? "",
      contentDesc: a["content-desc"] ?? "",
      packageName: a["package"] ?? "",
      clickable: a["clickable"] === "true",
      focused: a["focused"] === "true",
      password: a["password"] === "true",
      bounds: parseBounds(a["bounds"]),
      scrollable: a["scrollable"] === "true",
      longClickable: a["long-clickable"] === "true",
      checkable: a["checkable"] === "true",
      checked: a["checked"] === "true",
      enabled: a["enabled"] !== "false",
      selected: a["selected"] === "true",
    });
    if (m[2] !== "/") open.push(nodes.length - 1);
  }
  return nodes;
}

/**
 * 页面指纹（方案第 4 节）：包名 + activity + 控件树的“稳定骨架”。
 * 骨架只取每个控件的层级、类名和 resource-id，丢弃文字与列表项内容；
 * 取去重后的集合，所以列表里商品多少不同，指纹不变。
 */
export function fingerprint(pkg: string, activity: string | null, nodes: readonly UiNode[]): string {
  const skeleton = skeletonEntries(nodes);
  return createHash("sha256")
    .update(JSON.stringify([pkg, activity ?? "", skeleton]))
    .digest("hex")
    .slice(0, 16);
}

/** 控件树的稳定骨架：每个控件的“层级 | 类名 | resource-id”，去重后排序。 */
export function skeletonEntries(nodes: readonly UiNode[]): string[] {
  return [...new Set(nodes.map((n) => `${n.depth}|${n.className}|${n.resourceId}`))].sort();
}

/** 骨架摘要，用于页面相似度比较。 */
export function skeletonSketch(nodes: readonly UiNode[]): number[] {
  return sketchOf(skeletonEntries(nodes));
}

/** 列表裁剪后可能留下反向矩形。没有坐标的旧树仍可提供文字，但不能用于点击。 */
function hasVisibleArea(n: UiNode): boolean {
  if (!n.bounds) return true;
  const [left, top, right, bottom] = n.bounds;
  return right > Math.max(left, 0) && bottom > Math.max(top, 0);
}

/** 页面上可见的文字（text 与 content-desc），去重后保持出现顺序；密码框内容不收集。 */
export function visibleTexts(nodes: readonly UiNode[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of nodes) {
    if (!hasVisibleArea(n)) continue;
    for (const t of [n.password ? "" : n.text, n.contentDesc]) {
      const v = t.trim();
      if (v !== "" && !seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  }
  return out;
}

/** 当前获得焦点的输入框；没有则为 null。 */
export function focusedInput(nodes: readonly UiNode[]): UiNode | null {
  return nodes.find((n) => n.focused && /EditText/.test(n.className)) ?? null;
}

export type { Locator } from "../shared/protocol.ts";

/**
 * 按 resource-id、文字、content-desc 找控件；同时给了多个条件时须全部满足。只返回有坐标的控件。
 * 真机上常见两种情况：文字放在可点击容器的 content-desc 里；或者文字在不可点击的子控件里。
 * 所以文字也会匹配 content-desc，命中的控件不可点击时改用离它最近的可点击祖先；可点击的命中优先。
 */
export function locate(nodes: readonly UiNode[], loc: Locator): UiNode | null {
  const want = {
    rid: loc.resource_id?.trim() ?? "",
    text: loc.text?.trim() ?? "",
    desc: loc.content_desc?.trim() ?? "",
  };
  if (!want.rid && !want.text && !want.desc) return null;
  const matches = nodes.filter(
    (n) =>
      n.bounds !== null && hasVisibleArea(n) &&
      (!want.rid || n.resourceId === want.rid) &&
      (!want.text || n.text.trim() === want.text || n.contentDesc.trim() === want.text) &&
      (!want.desc || n.contentDesc.trim() === want.desc),
  );
  const candidates = new Set<UiNode>();
  for (const m of matches) {
    const hit = m.clickable || m.longClickable ? m : clickableAncestor(nodes, m) ?? m;
    if (m.password || hit.password || m.enabled === false || hit.enabled === false || !hasVisibleArea(hit)) return null;
    candidates.add(hit);
  }
  return candidates.size === 1 ? [...candidates][0]! : null;
}

function clickableAncestor(nodes: readonly UiNode[], n: UiNode): UiNode | null {
  let p = n.parent;
  while (p >= 0) {
    const a = nodes[p]!;
    if (a.clickable && a.bounds) return a;
    p = a.parent;
  }
  return null;
}

export function center(b: [number, number, number, number]): [number, number] {
  return [Math.round((b[0] + b[2]) / 2), Math.round((b[1] + b[3]) / 2)];
}

/** 从 dumpsys activity activities 的输出中取前台的包名与 activity。 */
export function parseResumedActivity(dumpsys: string): { package: string; activity: string } | null {
  const m = dumpsys.match(/(?:topResumedActivity|mResumedActivity|ResumedActivity)[=:]\s*ActivityRecord\{[^}]*?\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/);
  if (!m) return null;
  const pkg = m[1]!;
  const act = m[2]!.startsWith(".") ? pkg + m[2]! : m[2]!;
  return { package: pkg, activity: act };
}

/** 给规划方看的屏幕元素（与 execution 的 ScreenElement 结构一致）。 */
export interface Element {
  longClickable?: boolean;
  resourceId?: string;
  scrollable?: boolean;
  text: string;
  desc: string;
  clickable: boolean;
  editable: boolean;
  focused: boolean;
  bounds: [number, number, number, number];
  labelFromChildren?: boolean;
  /** 开关状态；不是开关时为 undefined。 */
  checked?: boolean;
  /** 能不能点；不可点时照常列出，让规划方知道点了没用。 */
  enabled?: boolean;
  selected?: boolean;
}

/**
 * 从控件树提取给规划方看的元素：有坐标、面积不为零，且有文字、有描述、可点击或是输入框。
 * 没有文字的可点击容器，用它子孙控件的前两段文字作为文字（真机上文字常在不可点击的子控件里）。
 * 密码框内容不收集；最多返回 limit 个。
 */
export function screenElements(nodes: readonly UiNode[], limit = 120): Element[] {
  const out: Element[] = [];
  const childTexts = new Map<number, string[]>();
  nodes.forEach((n) => {
    if (!hasVisibleArea(n)) return;
    const t = (n.password ? "" : n.text).trim() || n.contentDesc.trim();
    if (!t) return;
    let p = n.parent;
    while (p >= 0) {
      const a = nodes[p]!;
      if (a.clickable) {
        const list = childTexts.get(p) ?? [];
        if (list.length < 2 && !list.includes(t)) list.push(t);
        childTexts.set(p, list);
        break;
      }
      p = a.parent;
    }
  });
  nodes.forEach((n, i) => {
    if (out.length >= limit || !n.bounds || !hasVisibleArea(n)) return;
    const editable = /EditText/.test(n.className);
    let text = (n.password ? "" : n.text).trim();
    const desc = n.contentDesc.trim();
    let fromChildren = false;
    if (!text && !desc && n.clickable) {
      text = (childTexts.get(i) ?? []).join(" ");
      fromChildren = text !== "";
    }
    if (!text && !desc && !n.clickable && !editable && !n.scrollable && !n.longClickable) return;
    out.push({
      text,
      desc,
      clickable: n.clickable,
      ...(n.resourceId ? { resourceId: n.resourceId } : {}),
      ...(n.scrollable ? { scrollable: true } : {}),
      ...(n.longClickable ? { longClickable: true } : {}),
      editable,
      focused: n.focused,
      bounds: n.bounds,
      ...(fromChildren ? { labelFromChildren: true } : {}),
      ...(n.checkable ? { checked: !!n.checked } : {}),
      ...(n.enabled === false ? { enabled: false } : {}),
      ...(n.selected ? { selected: true } : {}),
    });
  });
  return out;
}

/** 屏幕尺寸：取根控件的坐标范围。 */
export function screenSize(nodes: readonly UiNode[]): { width: number; height: number } | null {
  const b = nodes.find((n) => n.bounds)?.bounds;
  return b ? { width: b[2], height: b[3] } : null;
}

/** 一屏里列表的一个条目：同一行里的文字，第一段作标题。 */
export interface ListItem {
  title: string;
  texts: string[];
}

/**
 * 从一屏的控件树里整理列表条目（数列表时交给代码数，不让模型自己数：真机上模型拿到全部文字仍会漏数）。
 * 列表容器：面积最大的可滚动控件；没有可滚动控件时（真机：小红书设置页），取带文字子节点最多的控件。
 * 行：对容器里的每段文字往上找祖先，取“带文字的兄弟最多”的那一层（真机：带开关的设置行，可点的是开关，不是包住文字的那层）。
 * 文字自身就是一行（没有子节点）的，多是分组标题，单独列为 headers，不算条目。
 * reliable=false 时整理出来的条目不能当真：
 * - 有两个“条目”在同一水平线上并排：结构被拍平了（真机：美团 React Native 页面，一个地址的名称、联系人、电话都是平级的兄弟）；
 * - 有“条目”里竖着叠了 3 行以上可点的控件：把一整个分组当成了一行（真机：小红书隐私设置）。
 */
export function listItems(nodes: readonly UiNode[]): { items: ListItem[]; headers: string[]; reliable: boolean; page: string } {
  const label = (n: UiNode) => hasVisibleArea(n) ? (n.text || n.contentDesc).trim() : "";
  const kids: number[][] = nodes.map(() => []);
  nodes.forEach((n, i) => {
    if (n.parent >= 0) kids[n.parent]!.push(i);
  });
  const hasText: boolean[] = new Array(nodes.length).fill(false);
  for (let i = nodes.length - 1; i >= 0; i--) hasText[i] = label(nodes[i]!) !== "" || kids[i]!.some((c) => hasText[c]);
  const textKids = (i: number) => kids[i]!.filter((c) => hasText[c]).length;
  const area = (n: UiNode) => (n.bounds ? (n.bounds[2] - n.bounds[0]) * (n.bounds[3] - n.bounds[1]) : 0);

  const scrolls = nodes.map((n, i) => [n, i] as const).filter(([n]) => n.scrollable);
  let container = scrolls.length ? scrolls.reduce((a, b) => (area(b[0]) > area(a[0]) ? b : a))[1] : -1;
  if (container < 0) {
    let best = -1;
    nodes.forEach((_, i) => {
      if (best < 0 || textKids(i) > textKids(best)) best = i;
    });
    container = best;
  }
  if (container < 0) return { items: [], headers: [], reliable: false, page: "" };

  const rows = new Map<number, string[]>();
  nodes.forEach((n, i) => {
    const t = label(n);
    // 容器自身带文字时没有「行」这一层，跳过；否则 row 会落到 undefined 上。
    if (!t || i === container) return;
    const chain: number[] = [];
    let p = i;
    while (p >= 0 && p !== container) {
      chain.push(p);
      p = nodes[p]!.parent;
    }
    if (p !== container) return;
    // 兄弟（父节点里带文字的子节点）最多的那一层；一样多时取更低的一层
    let row = chain[0]!;
    for (const a of chain) if (textKids(nodes[a]!.parent) > textKids(nodes[row]!.parent)) row = a;
    const list = rows.get(row) ?? [];
    list.push(t);
    rows.set(row, list);
  });
  const items: ListItem[] = [];
  const headers: string[] = [];
  const spans: Array<[number, number]> = [];
  /** 子树里（不含自身）可点控件占了几个互不重叠的纵向区间：竖着叠了几行可点的东西。 */
  const clickableLines = (i: number): number => {
    const ys: Array<[number, number]> = [];
    const walk = (j: number) => {
      for (const c of kids[j]!) {
        const b = nodes[c]!.bounds;
        if (nodes[c]!.clickable && b && b[3] > b[1]) ys.push([b[1], b[3]]);
        walk(c);
      }
    };
    walk(i);
    ys.sort((a, b) => a[0] - b[0]);
    let lines = 0;
    let bottom = -Infinity;
    for (const [t, b] of ys) {
      if (t >= bottom) lines++;
      bottom = Math.max(bottom, b);
    }
    return lines;
  };
  let grouped = false;
  for (const [row, texts] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    if (kids[row]!.length === 0) headers.push(texts[0]!);
    else {
      items.push({ title: texts[0]!, texts });
      // 一个“条目”里竖着叠了好几行可点的东西，说明把一整个分组当成了一行（真机：小红书隐私设置）；
      // 横着并排的不算（真机：设置页底部的几个协议链接）
      if (clickableLines(row) >= 3) grouped = true;
      const b = nodes[row]!.bounds;
      if (b && b[3] > b[1]) spans.push([b[1], b[3]]);
    }
  }
  const sideBySide = spans.some(([t1, b1], i) => spans.some(([t2, b2], j) => j > i && Math.min(b1, b2) - Math.max(t1, t2) > 0.5 * Math.min(b1 - t1, b2 - t2)));
  // 页面标题：列表容器外的第一段文字（如“设置”“通用设置”），跨屏合并时用来区分页面；
  // 不用页面指纹，因为指纹的骨架含可见行的结构，滚动后会变（真机：小红书设置页滑到底后指纹变了）
  const inside = (i: number) => {
    for (let p = i; p >= 0; p = nodes[p]!.parent) if (p === container) return true;
    return false;
  };
  const page = nodes.find((n, i) => label(n) !== "" && !inside(i));
  return { items, headers, reliable: items.length > 0 && !sideBySide && !grouped, page: page ? label(page) : "" };
}
