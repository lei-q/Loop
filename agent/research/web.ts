/**
 * Web tools for the 网页搜索 chat skill: search (Bing, reachable from China without a key) and
 * read a page as plain text. Results are untrusted data for the model.
 */
import { tool } from "ai";
import { z } from "zod";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const HEADERS = { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6" };

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " ", "&ensp;": " ", "&emsp;": " " };
export function decode(s: string): string {
  return s
    .replace(/&(?:amp|lt|gt|quot|nbsp|ensp|emsp|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
// Inline tags (Bing bolds the query words) join without a space; others become a space.
const strip = (s: string) => decode(s.replace(/<\/?(?:strong|b|em|i|mark|span)\b[^>]*>/gi, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** Bing's tracking links (`/ck/a?…&u=a1<base64url>`) → the real address. */
export function realUrl(href: string): string {
  const u = decode(href);
  const m = u.match(/[?&]u=a1([^&]+)/);
  if (!m) return u;
  try {
    return Buffer.from(m[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return u;
  }
}

export function parseBing(html: string, max = 8): SearchResult[] {
  const out: SearchResult[] = [];
  for (const chunk of html.split('<li class="b_algo"').slice(1)) {
    const h = chunk.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!h) continue;
    const p = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/) ?? chunk.match(/class="b_lineclamp\d*"[^>]*>([\s\S]*?)<\/(?:p|div)>/);
    const url = realUrl(h[1]);
    if (!/^https?:\/\//.test(url)) continue;
    out.push({ title: strip(h[2]), url, snippet: p ? strip(p[1]).slice(0, 240) : "" });
    if (out.length >= max) break;
  }
  return out;
}

async function bing(query: string, max: number): Promise<SearchResult[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-Hans&count=15`;
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`搜索失败：HTTP ${res.status}`);
  return parseBing(await res.text(), max);
}

/** How many results mention at least one of the query's words. */
export function relevance(query: string, rs: SearchResult[]): number {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  if (!words.length) return rs.length;
  return rs.filter((r) => words.some((w) => `${r.title} ${r.snippet}`.toLowerCase().includes(w))).length;
}

export async function webSearch(query: string, max = 8): Promise<SearchResult[]> {
  const q = query.trim().replace(/\s+/g, " ");
  const good = (rs: SearchResult[], words: string) => rs.length > 0 && relevance(words, rs) * 2 >= rs.length;
  let best = await bing(q, max);
  if (good(best, q)) return best;
  // Bing degrades on long queries (results about 「小」 for 「小红书 笔记 限流 原因」) but is good
  // on short ones: drop words from the end and search again, up to 3 more times.
  const words = q.split(" ");
  for (let n = words.length - 1, tries = 0; n >= 2 && tries < 3; n--, tries++) {
    const shorter = words.slice(0, n).join(" ");
    const rs = await bing(shorter, max).catch(() => []);
    if (good(rs, shorter)) return rs;
    if (relevance(q, rs) > relevance(q, best)) best = rs;
  }
  return best;
}

/** The readable text of an HTML page: title + body without scripts, styles and markup. */
export function pageText(html: string, max = 6000): { title: string; text: string } {
  const title = strip(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const body = html
    .replace(/<(head|script|style|noscript|svg|nav|footer|header|form)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");
  const text = decode(body.replace(/<[^>]+>/g, " "))
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 1)
    .join("\n");
  return { title, text: text.slice(0, max) };
}

export async function fetchPage(url: string, max = 6000): Promise<{ url: string; title: string; text: string }> {
  if (!/^https?:\/\//i.test(url)) throw new Error("只能打开 http/https 网址");
  const host = new URL(url).hostname;
  // No local or private network addresses: the model chose this URL from untrusted pages.
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[?::1\]?$)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    throw new Error("不能打开本机或内网地址");
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15_000), redirect: "follow" });
  if (!res.ok) throw new Error(`打开失败：HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  const raw = (await res.text()).slice(0, 2_000_000);
  if (!/html|xml/.test(type)) return { url: res.url, title: "", text: raw.slice(0, max) };
  return { url: res.url, ...pageText(raw, max) };
}

/** Per answer at most: searches and pages. A model told "最多搜 3 次" may still search 16 times. */
export const WEB_LIMITS = { web_search: 4, fetch_page: 3 };

/** The tools a chat skill can ask for (`tools:` in its front matter). One set per answer. */
export function webTools(names: string[], limits = WEB_LIMITS, observed?: Set<string>) {
  const used = { web_search: 0, fetch_page: 0 };
  const over = (k: keyof typeof used) => ++used[k] > limits[k];
  const all = {
    web_search: tool({
      description: `在网上搜索，返回标题、网址和摘要。用 2–3 个具体的关键词，词之间用空格隔开（如「小红书 限流 原因」）；短查询更准。一次回答最多搜 ${limits.web_search} 次。`,
      inputSchema: z.object({ query: z.string().describe("搜索关键词") }),
      execute: async ({ query }) => {
        if (over("web_search")) return `这次回答已经搜了 ${limits.web_search} 次，不能再搜了：用已经找到的写回答，没找到的直说。`;
        try {
          const r = await webSearch(query);
          for (const result of r) observed?.add(result.url);
          return r.length ? r : "没有搜到结果，换个说法再试";
        } catch (e) {
          return `搜索出错：${(e as Error).message}`;
        }
      },
    }),
    fetch_page: tool({
      description: `打开一个网址，返回网页标题和正文（最多约 6000 字）。一次回答最多打开 ${limits.fetch_page} 个。`,
      inputSchema: z.object({ url: z.string().describe("完整网址，http 或 https 开头") }),
      execute: async ({ url }) => {
        if (over("fetch_page")) return `这次回答已经打开了 ${limits.fetch_page} 个网页，不能再打开了：用已经读到的写回答。`;
        try {
          const page = await fetchPage(url);
          observed?.add(page.url);
          return page;
        } catch (e) {
          return `打开出错：${(e as Error).message}`;
        }
      },
    }),
  };
  return Object.fromEntries(Object.entries(all).filter(([k]) => names.includes(k)));
}
