import type { UiNode } from "./ui-tree.ts";

export interface RankedRow {
  title: string;
  author: string;
  likes: string;
}

export interface RankedScreen {
  kind: "视频" | "笔记" | "评论";
  rows: RankedRow[];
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
  const cards: { x: number; y: number; row: RankedRow }[] = [];
  nodes.forEach((node, i) => {
    if (!node.clickable || !node.bounds || node.password || (node.packageName && node.packageName !== pkg)) return;
    const [x, y, right, bottom] = node.bounds;
    if (right - x < width * 0.4 || right - x > width * 0.55 || bottom <= y) return;
    const parts = children[i]!;
    const title = video ? parts.find((c) => c.resourceId.endsWith("/desc")) : parts.find((c) => c.text && c.bounds && c.bounds[2] - c.bounds[0] > width * 0.35);
    if (!title?.text.trim()) return;
    const author = parts.find((c) => c.resourceId.endsWith("/--"))?.text ?? "";
    const likes = parts.map((c) => c.contentDesc.match(/喜欢([\d.]+[万亿wW]?\+?)[，,]/)?.[1]).find(Boolean) ?? "";
    cards.push({ x, y, row: { title: clean(title.text), author: clean(author), likes } });
  });
  if (!cards.length) return;
  cards.sort((a, b) => a.y - b.y || a.x - b.x);
  return { kind: video ? "视频" : "笔记", rows: cards.map((c) => c.row) };
}
