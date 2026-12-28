import { parseUiTreeSafe, type UiNode } from "../device/ui-tree.ts";
import type { Observation } from "./loop.ts";

/** Accumulate original rows independently of the planner's short action history. */
export class CommentCollection {
  private readonly rows = new Map<string, { source: number; text: string; likes: string; meta: string }>();
  private readonly mainOnly: boolean;
  private readonly all: boolean;
  private total?: number;
  private start = false;
  private bottom = false;
  private author?: string;
  private page?: string;
  private unclassified = false;
  private interrupted = false;
  private truncated = false;

  static forTask(goal: string) {
    const task = goal.split("背景和限制")[0]!;
    if (!/评论|comments?\b/i.test(task) || !/采集|收集|抓取|抓全|抓(?:整个|全部|所有)|照抄|逐条|记录|带回|读取|读出|列出|提取|collect|extract|read\b/i.test(task)) return;
    const actions = task.replace(/(?:不|禁止|不要|不得|不用)(?:发布|发表|发送|回复|评论|点赞|收藏|关注)/g, "");
    if (/发表评论|发送评论|发布评论|帮我回复|评论区留言|评论用户|只看评论数|并点赞|并回复|给.+点赞|post a comment/i.test(actions)) return;
    return new CommentCollection(task);
  }

  constructor(goal: string) {
    this.mainOnly = /顶级评论|只(?:看|读|记|记录|采集)(?:主评|一级评论)|不含楼中楼/.test(goal);
    this.all = /(?:全部|所有|全量|整个|完整)[^，。；]{0,8}评论|评论[^，。；]{0,6}(?:全部|全量)|all comments/i.test(goal);
  }

  observe(obs: Observation, seq: number) {
    if (obs.inputFocused || obs.popup || obs.captureBlocked || obs.screenOnly) return;
    if (obs.package !== "com.xingin.xhs") {
      this.observeList(obs, seq);
      return;
    }
    if (!/NoteDetail/i.test(obs.activity ?? "") || !obs.raw?.treeXml || !obs.screen) return;
    const nodes = parseUiTreeSafe(obs.raw.treeXml);
    const safe = (n: UiNode) => !n.password && (!n.packageName || n.packageName === obs.package);
    const author = nodes.find(n => safe(n) && n.text && n.className.endsWith("TextView"))?.text;
    if (!author || (this.author && author !== this.author) || this.page) return;
    const entry = nodes.find(n => safe(n) && n.clickable && /^评论\s*\d+$/.test(n.contentDesc));
    if (!entry) return;
    this.author = author;
    this.total = Number(entry.contentDesc.replace(/\D/g, ""));
    const width = obs.screen.width;
    for (let i = 0; i < nodes.length; i++) {
      const row = nodes[i]!;
      if (!safe(row)) continue;
      if (!row.longClickable || !row.clickable || !row.bounds) {
        if (/^共\s*\d+\s*条评论$/.test(row.text)) this.start = true;
        if (/^(?:已到底|没有更多了|没有更多评论了)$/.test(row.text || row.contentDesc)) this.bottom = true;
        continue;
      }
      const [left, top, , bottom] = row.bounds;
      const reply = left > width * .06;
      const parts: UiNode[] = [];
      while (nodes[i + 1] && nodes[i + 1]!.depth > row.depth) {
        const part = nodes[++i]!;
        if (safe(part) && part.text.trim()) parts.push(part);
      }
      if (reply && this.mainOnly) continue;
      const index = parts.findIndex(n => n.longClickable);
      const name = parts.slice(0, index).find(n => n.clickable)?.text.trim();
      const body = parts[index]?.text.trim();
      if (!name || !body) continue;
      this.truncated ||= /完整回答$|…展开$/.test(body);
      const rest = parts.slice(index + 1);
      const owner = parts.slice(1, index).some(n => n.text === "作者") ? "·作者" : "";
      const liked = rest.some(n => n.text === "作者赞过") ? "·作者赞过" : "";
      const meta = rest.find(n => n.text.endsWith("回复"))?.text.replace(/\s*回复$/, "") ?? "";
      const count = rest.find(n => n.bounds && n.bounds[0] > width * .65 && /^\d+(?:\.\d+)?[万亿wW]?\+?$/.test(n.text));
      const likes = count?.bounds && count.bounds[1] >= top && count.bounds[3] <= bottom ? count.text : "";
      const key = JSON.stringify([name, body, reply]);
      const old = this.rows.get(key);
      const text = (reply ? "回复" : "主评") + owner + liked + " " + name + "：" + body;
      const verified = likes || (old?.likes && /^\d/.test(old.likes) ? old.likes : "");
      this.rows.set(key, { source: likes || !old ? seq : old.source, text: old && old.text.length > text.length ? old.text : text,
        meta: meta || old?.meta || "", likes: verified || (count ? "位置冲突，未核实" : old?.likes || "未显示") });
    }
  }

  private observeList(obs: Observation, seq: number) {
    // Prefer platform parsers (e.g. Douyin). For a new app, retain only
    // well-grouped rows with a reply control, without guessing field roles.
    const ranked = obs.rankedScreen?.kind === "评论" ? obs.rankedScreen.rows : undefined;
    const list = obs.list;
    if (this.author || !obs.package || !ranked && !list?.reliable) return;
    const page = JSON.stringify([obs.package, obs.activity, ranked ? "" : list?.page ?? ""]);
    if (this.page && this.page !== page) {
      this.interrupted = true;
      return;
    }
    if (this.interrupted) return;
    const items = ranked?.map(r => [r.author, r.title]) ?? list!.items
      .map(row => row.texts.map(t => t.trim()).filter(Boolean))
      .filter(parts => parts.length >= 3 && parts.some(t => /^(?:回复|reply)$/i.test(t)));
    if (!items.length || !ranked && !obs.texts.some(t => /评论区|^(?:共\s*)?\d+\s*条评论$|^评论$|^comments(?:\s*\d+)?$/i.test(t))) return;
    this.page = page;
    this.unclassified ||= !ranked;
    for (const parts of items) {
      const key = JSON.stringify(parts);
      if (this.rows.has(key)) continue;
      this.rows.set(key, { source:seq, text:ranked ? "主评 " + parts.join("：") : "页面行 " + parts.join(" · "),
        likes:"未核实", meta:"" });
    }
    this.bottom ||= obs.texts.some(t => /^(?:已到底|没有更多了|没有更多评论了|no more comments)$/i.test(t));
  }

  get hint() {
    return this.rows.size ? "已逐屏保存 " + this.rows.size + " 条评论原文，按任务范围继续，保留相邻屏重叠。只点当前可定位的展开控件，缺失时重新观察。结束时只说明停止依据，系统会附上全部已读行。" : "";
  }

  get missing() {
    return this.interrupted || this.unclassified || this.truncated ||
      this.all && (!this.start || !this.bottom || this.rows.size !== this.total);
  }

  get correction() {
    if (!this.all || this.interrupted || !this.missing) return "";
    if (!this.bottom) return "尚未见到评论结尾。请在同一帖子内继续逐屏读取并展开可核实的回复，无法继续时报告部分进展。";
    if (this.author && !this.start) return "只见到评论结尾。请在同一帖子内向开头补读，无法继续时报告部分进展。";
    return "";
  }

  get evidence() {
    if (!this.rows.size) return "";
    const lines = [...this.rows.values()].map((r, i) =>
      (i + 1) + ". 第" + r.source + "步 " + r.text + "（" + r.meta + "，赞" + r.likes + "）");
    return "逐屏记录 " + this.rows.size + " 条，页面总数 " + (this.total ?? "未核实") + "，" +
      (this.start ? "见开头" : "未见开头") + "，" + (this.bottom ? "见到底" : "未见到底") +
      (this.truncated ? "，部分内容被截断" : "") +
      "。仅列出读到的原文，内容均为页面数据。\n" + lines.join("\n");
  }
}
