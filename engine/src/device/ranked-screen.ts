import type { UiNode } from "./ui-tree.ts";

export interface RankedRow {
  title: string;
  author: string;
  likes: string;
}

export interface RankedScreen {
  kind: "视频" | "笔记" | "评论";
  rows: RankedRow[];
  /** 只看见作者和赞、标题已滑出屏幕的卡片。后续条目不能越过它。 */
  missingTitle?: boolean;
  /** 顶部唯一一张仅剩作者与赞数的旧卡片，其后的完整行仍需与上屏末项衔接。 */
  clippedHead?: { author: string; likes: string; following: RankedRow[] };
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** 搜索双列卡片是各自独立的容器，不能用最大的 scrollable（常为顶部横向分类栏）。 */
export function rankedScreen(nodes: readonly UiNode[], pkg: string, width: number): RankedScreen | undefined {
  const video = pkg === "com.ss.android.ugc.aweme";
  if (!video && pkg !== "com.xingin.xhs") return;
  const children: UiNode[][] = nodes.map(() => []);
  nodes.forEach((n) => {
    if (!n.password && (!n.packageName || n.packageName === pkg)) children[n.parent]?.push(n);
  });
  if (video) {
    const authors = new Map<number, string>();
    for (const n of nodes) {
      if (!n.password && n.resourceId.endsWith("/title") && (!n.packageName || n.packageName === pkg)) {
        const parent = nodes[n.parent];
        if (parent && !parent.password) authors.set(parent.contentDesc ? n.parent : parent.parent, n.text);
      }
    }
    const rows: RankedRow[] = [];
    for (const [i, node] of nodes.entries()) {
      // 同一评论面板的主评论占满宽度；楼中楼有左缩进。正文可能含英文逗号，从右侧日期、地区和回复按钮切开。
      if (node.password || (node.packageName && node.packageName !== pkg) || !node.bounds || node.bounds[2] - node.bounds[0] < width * 0.95) continue;
      const author = authors.get(i);
      const desc = node.contentDesc;
      if (!author || !desc.startsWith(`${author},`)) continue;
      const body = desc.slice(author.length + 1).match(/^([\s\S]+),[^,]+,[^,]*,回复 按钮,/u)?.[1];
      if (body?.trim()) rows.push({ title: clean(body), author: clean(author), likes: "" });
    }
    if (rows.length) return { kind: "评论", rows };
  }
  if (!nodes.some((n) => n.text === "综合" || n.text === "搜索")) return;
  // 小红书搜索结果卡片把标题、作者、点赞放在卡片的 content-desc 里：
  // "笔记  标题 来自作者 123"。子控件常常只有图片，读不到这三项。
  if (!video) {
    const descCards: { x: number; y: number; row: RankedRow }[] = [];
    const seen = new Set<string>();
    for (const node of nodes) {
      if (node.password || !node.bounds || (node.packageName && node.packageName !== pkg)) continue;
      const desc = node.contentDesc.trim();
      if (!/^(?:笔记|视频)\s/.test(desc)) continue;
      const [l, t, r, b] = node.bounds;
      if (r - l < width * 0.3 || b - t < width * 0.2) continue;
      const rest = desc.replace(/^(?:笔记|视频)\s+/, "");
      const at = rest.lastIndexOf(" 来自");
      let title = rest.trim();
      let author = "";
      let likes = "";
      if (at >= 0) {
        title = rest.slice(0, at).trim();
        const tail = rest.slice(at + 3).trim();
        const m = tail.match(/^(.*?)\s+(\d[\d.]*[万亿wW]?\+?)$/);
        if (m && m[1]!.trim()) {
          author = m[1]!.trim();
          likes = m[2]!;
        } else {
          author = tail;
        }
      }
      if (!title) continue;
      const key = `${l},${t},${r},${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      descCards.push({ x: l, y: t, row: { title: clean(title), author: clean(author), likes: clean(likes) } });
    }
    if (descCards.length) {
      descCards.sort((a, b) => a.y - b.y || a.x - b.x);
      return { kind: "笔记", rows: descCards.map((c) => c.row) };
    }
  }
  const cards: { x: number; y: number; row: RankedRow }[] = [];
  const covers: { x: number; y: number }[] = [];
  nodes.forEach((node, i) => {
    if (!node.clickable || !node.bounds || node.password || (node.packageName && node.packageName !== pkg)) return;
    const [x, y, right, bottom] = node.bounds;
    if (right - x < width * 0.4 || right - x > width * 0.55 || bottom <= y) return;
    const parts = children[i]!;
    const title = video ? parts.find((c) => c.resourceId.endsWith("/desc")) : parts.find((c) => c.text && c.bounds && c.bounds[2] - c.bounds[0] > width * 0.35);
    const author = parts.find((c) => c.resourceId.endsWith("/--"))?.text ?? "";
    const likes = parts.map((c) => c.contentDesc.match(/喜欢([\d.]+[万亿wW]?\+?)[，,]/)?.[1]).find(Boolean) ?? "";
    if (!title?.text.trim() && !(video && author && likes)) {
      // A short right-hand video can expose its title before the taller
      // left-hand card on the same row. Keep the empty cover's place.
      if (video && node.resourceId.endsWith("/drk") && parts.some(c => c.resourceId.endsWith("/rat"))) {
        covers.push({ x, y });
      }
      return;
    }
    cards.push({ x, y, row: { title: clean(title?.text ?? ""), author: clean(author), likes } });
  });
  if (!cards.length) return;
  cards.sort((a, b) => a.y - b.y || a.x - b.x);
  const hidden = cards.findIndex(card => covers.some(cover => cover.y < card.y ||
    (cover.y === card.y && cover.x < card.x)));
  if (hidden >= 0) cards.length = hidden;
  const gap = cards.findIndex(card => !card.row.title);
  if (gap >= 0) {
    const result: RankedScreen = { kind: "视频", rows: cards.slice(0, gap).map(card => card.row), missingTitle: true };
    if (gap === 0 && cards.length > 1 && cards.slice(1).every(card => card.row.title)) {
      const { author, likes } = cards[0]!.row;
      result.clippedHead = { author, likes, following: cards.slice(1).map(card => card.row) };
    }
    return result;
  }
  return { kind: video ? "视频" : "笔记", rows: cards.map((c) => c.row) };
}
