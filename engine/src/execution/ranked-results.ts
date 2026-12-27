import type { RankedRow } from "../device/ranked-screen.ts";
import type { Observation } from "./loop.ts";
import { videoResultTab } from "./navigation.ts";

/** 只识别明确要求逐条读取的任务。计数、搜索词、互动指令不是结果清单。 */
export interface RankedRequest {
  kind: "视频" | "笔记" | "评论";
  limit: number;
  query?: string;
}

export function rankedRequest(text: string): RankedRequest | null {
  const plain = text.replace(/「[^」]*」|“[^”]*”|"[^"]*"/g, "");
  const m = plain.match(/前(?:面)?\s*([1-9]\d?|[二两三四五六七八九十])\s*(?:个|条|篇)?\s*(视频|笔记|评论)/);
  if (!m || /(?:点赞|收藏|删除|回复|发布|跳过|忽略|不要|不读)\s*(?:靠)?$/.test(plain.slice(0, m.index))) return null;
  if (/点赞(?!数|量)|收藏(?!数|量)|删除|回复|发布|发送|转发|关注(?!数)|一共|多少|几个|总数|总结|概括|翻译|分析/.test(plain)) return null;
  const limit = Number(m[1]) || "零一二三四五六七八九十".indexOf(m[1]!.replace("两", "二"));
  if (limit < 2 || limit > 20) return null;
  if (m[2] !== "评论" && !(/标题/.test(plain) && /作者/.test(plain) && /点赞数|赞数|获赞/.test(plain))) return null;
  const query = text.match(/搜(?:索)?\s*[「“"]([^」”"]+)[」”"]/u)?.[1];
  return { kind: m[2] as RankedRequest["kind"], limit, ...(query ? { query } : {}) };
}

/** 清单行的字段分隔符：不能用竖线，作者名里经常带「｜」。 */
const SEP = " · ";

export function rankedRule({ kind, limit }: RankedRequest): string {
  const fields = kind === "评论" ? "仅原视频主评论，不含楼中楼，不要切换视频" : `每行格式：序号. 标题${SEP}作者${SEP}点赞数（保留万等单位）；列表卡片上读不到的字段，点开该条详情读，读完返回，只写详情里明确显示的数字`;
  return `按首次出现顺序取前 ${limit} 条${kind}，${fields}。每条单独一行；先记录再小幅上滑，缺字段只补原条目，不拿后面的凑数。无法核全时用 fail，不要把缺项或截断当成完成。`;
}

export function checkRanked(request: RankedRequest, claim: string): string | null {
  const lines = claim.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length !== request.limit) return `请按顺序逐条分行交付 ${request.limit} 条${request.kind}，当前有 ${lines.length} 行`;
  const keys = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const match = line.match(/^(\d+)[.、）)]\s*(.+)$/);
    if (!match || Number(match[1]) !== i + 1) return `第 ${i + 1} 行请按首见顺序编号`;
    const body = match[2]!.trim();
    let key = body;
    if (request.kind !== "评论") {
      // 标题可能自带竖线，从右侧取作者和点赞数。
      const sep = body.includes(SEP) ? SEP : "｜";
      const fields = (sep === SEP ? body.split(SEP) : body.split(/[｜|]/)).map((s) => s.trim());
      const likes = fields.pop() ?? "";
      const author = fields.pop() ?? "";
      const title = fields.join(sep);
      if (!completeText(title) || !completeText(author) || !LIKE_COUNT.test(likes)) return `第 ${i + 1} 条缺完整标题、作者或点赞数，请只回查该条`;
      key = JSON.stringify([title, author]);
    } else if (!completeText(body) || /[:：]$/.test(body)) return `第 ${i + 1} 条评论内容不完整`;
    if (keys.has(key)) return `第 ${i + 1} 条重复，请核对原顺序`;
    keys.add(key);
  }
  return null;
}

const LIKE_COUNT = /^\d+(?:\.\d+)?[万亿wW]?\+?$/;

/** 视频笔记的点赞数字可能只有文字。仅接受底部完整的评论输入、
 * 点赞、收藏、评论四个相邻控件，缺数字时不推断为零。 */
function videoLikes(obs: Observation): string | undefined {
  if (!obs.screen || obs.package !== "com.xingin.xhs" || !obs.activity?.endsWith(".DetailFeedActivity")) return;
  const { width, height } = obs.screen;
  const bar = (obs.elements ?? []).filter(e => e.enabled !== false && e.clickable &&
    e.bounds[1] > height * 0.85 && e.bounds[3] === height)
    .sort((a, b) => a.bounds[0] - b.bounds[0]);
  const [editor, likes, saves, comments] = bar;
  if (bar.length !== 4 || !editor || !likes || !saves || !comments || !editor.text.startsWith("说点什么") ||
      !likes.labelFromChildren || likes.desc || !LIKE_COUNT.test(likes.text) ||
      !/^收藏\s*\d/.test(saves.desc) || !/^评论\s*\d/.test(comments.desc)) return;
  if (editor.bounds[0] !== 0 || comments.bounds[2] !== width || !bar.every((e, i) =>
    e.bounds[1] === likes.bounds[1] && e.bounds[3] === likes.bounds[3] && (!i || e.bounds[0] === bar[i - 1]!.bounds[2]))) return;
  return likes.text;
}
const completeText = (s: string) => !!s && !/^(?:未知|不详|未显示|未获取|缺作者|缺点赞数|[-—?？]+)$|…$|\.{3}$|已截断/.test(s);

/** 每个子目标独立持有，重试沿用首见次序。满额后只允许补缺，不置换任何一行。 */
export class RankedResults {
  readonly request: RankedRequest;
  private readonly rows: RankedRow[] = [];
  private readonly rowSources = new Map<RankedRow, Partial<Record<keyof RankedRow,number>>>();
  private frame?: number;

  get sources() {
    return this.rows.map(row => ({...this.rowSources.get(row)}));
  }

  private markSources(row: RankedRow) {
    if (this.frame === undefined) return;
    const sources = this.rowSources.get(row) ?? {};
    for (const field of ["title", "author", "likes"] as const) {
      if (row[field]) sources[field] ??= this.frame;
    }
    this.rowSources.set(row,sources);
  }
  private page: string | null = null;
  private initialTab?: string;
  private currentTab?: string;
  private readonly visible = new Set<number>();
  /** 当屏每一行明确显示出来的点赞数（没有数字时为空串）；补录只能照它核对 0。 */
  private readonly screenLikes = new Map<number, string>();
  private sawCards = false;
  private gap = false;
  private scrolled = false;

  get needsEvidence(): boolean {
    return this.sawCards && !this.evidence;
  }

  constructor(request: RankedRequest) {
    this.request = request;
  }

  observe(obs: Observation, previousPrimitive?: string, seq?: number, errorCode?: string): void {
    this.frame = seq;
    if (previousPrimitive === "act.swipe" && this.rows.length) this.scrolled = true;
    this.visible.clear();
    this.screenLikes.clear();
    this.currentTab = undefined;
    // 笔记详情页：列表卡片上没有的字段（常见是点赞数只有「赞」），从这条笔记的详情补。
    if (/NoteDetail/i.test(obs.activity ?? "") || (obs.package === "com.xingin.xhs" && obs.activity?.endsWith(".DetailFeedActivity"))) {
      if (!this.page?.startsWith(obs.package + "/")) return;
      this.fillFromDetail(obs);
      return;
    }
    const screen = obs.rankedScreen;
    if (!screen || screen.kind !== this.request.kind) return;
    this.sawCards = true;
    const page = `${obs.package}/${obs.activity ?? ""}`;
    if (this.page && this.page !== page) {
      // A note detail page is an intentional detour. Keep the collected rows
      // when returning to the same search results activity, even if the app
      // assigned a new fingerprint after the detail page was closed.
      if (!this.page.startsWith(obs.package + "/") || !/SearchResult|GlobalSearch|Search/i.test(obs.activity ?? "")) return;
    }
    // 部分应用滚动后搜索框会离屏。抖音已识别出分类时，必须持续核对关键词及选中分类。
    if (this.request.query && this.rows.length === 0 && !obs.elements?.some((e) => e.text === this.request.query)) return;
    if (screen.kind === "视频" && this.request.query) {
      this.currentTab = videoResultTab(obs, this.request.query);
      if (!this.page) this.initialTab = this.currentTab;
      if (this.initialTab && this.currentTab !== this.initialTab) return;
    }
    const sameCard = (a: RankedRow, b: RankedRow) => a.title === b.title && (!a.author || !b.author || a.author === b.author);
    const head = screen.clippedHead;
    const priorTail = this.rows.at(-1);
    // A clipped card alone cannot establish continuity. Also require the
    // previous tail in full, following that uniquely matched earlier card.
    const connectedHead = head && priorTail && this.verifiedVideoList &&
      this.rows.filter(r => r.author === head.author && r.likes === head.likes).length === 1 &&
      this.rows.some(r => r !== priorTail && r.author === head.author && r.likes === head.likes) &&
      head.following.some(r => sameCard(priorTail, r) && r.author && r.author === priorTail.author);
    const rows = connectedHead ? head.following : screen.rows;
    const overlap = rows.some(row => this.rows.some(existing => sameCard(existing, row)));
    if (this.rows.length && !overlap) {
      if (screen.kind === "评论") return;
      // 搜索初帧可能来自缓存。宿主明确拒绝失效点按时，用户仍在原位，
      // 仅在同词同分类的首屏整批刷新后重建，滑动后仍须核对上一屏末项。
      const staleTap = previousPrimitive === "act.tap" && (errorCode === "page_changed" || errorCode === "element_stale");
      const refreshed = previousPrimitive === "act.wait" || (staleTap && page === this.page && this.verifiedVideoList);
      if (refreshed && !this.scrolled && !screen.missingTitle && screen.rows.length) {
        this.rows.length = 0;
        this.rowSources.clear();
        this.initialTab = this.currentTab;
      }
    }
    // 双列视频底部往往仅有封面，滑动后须再看到上一屏末项，才能按顺序追加。
    const tail = this.rows.at(-1);
    const video = screen.kind === "视频";
    let connected = !video || !tail;
    this.gap = !!screen.missingTitle && !connectedHead;
    this.page = page;
    for (const row of rows) {
      const matches = this.rows.filter(r => sameCard(r, row));
      if (matches.length === 1) {
        const existing = matches[0]!;
        if (existing === tail) connected = true;
        existing.author ||= row.author;
        existing.likes ||= row.likes;
        this.markSources(existing);
        const index = this.rows.indexOf(existing) + 1;
        this.visible.add(index);
        this.screenLikes.set(index, row.likes);
      } else if (!matches.length && connected && this.rows.length < this.request.limit) {
        this.rows.push({ ...row });
        this.markSources(this.rows.at(-1)!);
        this.visible.add(this.rows.length);
        this.screenLikes.set(this.rows.length, row.likes);
      }
    }
    if (!connected) this.gap = true;
  }

  get needsOverlap(): boolean {
    return this.gap && this.rows.length < this.request.limit;
  }

  get verifiedVideoList(): boolean {
    return this.rows.length > 0 && this.currentTab === this.initialTab &&
      (this.currentTab === "综合" || this.currentTab === "视频");
  }

  get visibleIndices(): number[] {
    return [...this.visible];
  }

  /** 规划方只可补这张截图中仍在场的卡片，不能创建、改写或重排条目。 */
  supplement(values: unknown[]): void {
    if (this.request.kind === "评论") return;
    for (const value of values.slice(0, this.request.limit)) {
      if (!value || typeof value !== "object") continue;
      const { index, author, likes } = value as Record<string, unknown>;
      if (typeof index !== "number" || !this.visible.has(index)) continue;
      const row = this.rows[index - 1]!;
      if (typeof author === "string" && author.length <= 80 && !/[\r\n]/.test(author) && completeText(author.trim())) {
        if (row.author && row.author !== author.trim()) continue;
        row.author ||= author.trim();
        this.markSources(row);
      }
      if ((typeof likes === "string" || typeof likes === "number") && LIKE_COUNT.test(String(likes))) {
        const value = String(likes);
        // 屏幕上只有「赞」没有数字时，0 不是看到的值；只有该行当屏明确写着 0 才接受补录。
        if (value === "0" && this.screenLikes.get(index) !== "0") continue;
        row.likes ||= value;
        this.markSources(row);
      }
    }
  }

  /** 详情页只为唯一匹配的卡片补缺，不能用评论作者或正文里的数字补卡片。 */
  private fillFromDetail(obs: Observation): void {
    if (this.request.kind !== "笔记" || obs.popup || obs.popupDismiss || obs.captureBlocked) return;
    const texts = obs.texts ?? [];
    const elements = obs.elements ?? [];
    const all = [...texts, ...elements.flatMap((e) => [e.text, e.desc])];
    const likeCounts = new Set(all.flatMap(t => {
      const match = t.trim().match(/^(?:点赞|赞)[：:，,]?\s*(\d[\d.]*[万亿wW]?\+?)$/);
      return match ? [match[1]!] : [];
    }));
    const videoCount = videoLikes(obs);
    if (videoCount) likeCounts.add(videoCount);
    // 详情页的标题常常是截断的（「这露营装备够了吗？」），清单里还带话题和空格；按去空白/井号后的前 8 字匹配。
    const key = (s: string) => s.replace(/[#＃\s]+/g, "").slice(0, 8);
    const matches = this.rows.filter((r) => {
      if (r.title.length < 4) return false;
      const k = key(r.title);
      return k.length >= 4 && texts.some((t) => t.length >= 4 && (key(t).startsWith(k) || k.startsWith(key(t))));
    });
    if (matches.length !== 1) return;
    const row = matches[0]!;
    const video = obs.activity?.endsWith(".DetailFeedActivity");
    const authors = elements.filter(e => !e.labelFromChildren && e.enabled !== false && completeText(e.text.trim()) &&
      e.bounds[1] >= 0 && obs.screen && (video
        ? e.resourceId === "com.xingin.xhs:id/matrixNickNameView" && e.bounds[1] > obs.screen.height / 2
        : e.resourceId === "com.xingin.xhs:id/nickNameTV" && e.bounds[3] <= obs.screen.height / 5));
    if (authors.length === 1 && obs.package === "com.xingin.xhs") {
      const author = authors[0]!.text.trim();
      if (row.author && row.author !== author) return;
      row.author ||= author;
    }
    if (likeCounts.size === 1) row.likes ||= [...likeCounts][0]!;
    this.markSources(row);
  }

  /** 还缺字段的行（给规划方点名用）。 */
  get missing(): { index: number; title: string; fields: string[] }[] {
    return this.rows.map((r, i) => {
      const fields: string[] = [];
      if (!r.author) fields.push("作者");
      if (!r.likes && this.request.kind !== "评论") fields.push("点赞");
      return { index: i + 1, title: r.title, fields };
    }).filter((x) => x.fields.length > 0);
  }

  /** 自报完成被驳回时交给规划方的具体补法。 */
  get hint(): string {
    if (this.needsOverlap) return "视频列表中间有缺项，请小幅回滑，找到上一条已记录的标题后再继续。";
    const parts = this.missing.slice(0, 6).map((m) => `第 ${m.index} 行「${m.title.slice(0, 18)}」缺${m.fields.join("和")}`);
    if (parts.length) return `还需要补齐：${parts.join("；")}。逐条点开这些笔记的详情读，读完返回；列表卡片上的「赞」不是数字。`;
    return `清单还差 ${this.request.limit - this.rows.length} 条，先回到列表顶部按顺序补。`;
  }

  get progress(): string {
    if (this.request.kind === "评论") return this.rows.map((r, i) => `${i + 1}. ${r.author}：${r.title}`).join("\n");
    return this.rows.map((r, i) => `${i + 1}. ${r.title}${SEP}${r.author || "缺作者"}${SEP}${r.likes || "缺点赞数"}`).join("\n");
  }

  /** 已经建立的清单行数。用于判断页面变化是否带来了新的目标证据。 */
  get count(): number {
    return this.rows.length;
  }

  get evidence(): string | null {
    if (this.rows.length !== this.request.limit || this.rows.some((r) => !r.author || (!r.likes && this.request.kind !== "评论"))) return null;
    const formatted = this.progress;
    return checkRanked(this.request, formatted) ? null : formatted;
  }

  private lastSwipe: string | null = null;
  private staleSwipes = 0;

  /** 画面变化不代表前 N 条有进展。第 4 次相同清单的滑动不再派发。 */
  stalled(): boolean {
    if (!this.rows.length) return false;
    const current = this.progress;
    this.staleSwipes = this.lastSwipe === current ? this.staleSwipes + 1 : 0;
    this.lastSwipe = current;
    return this.staleSwipes >= 3;
  }
}
