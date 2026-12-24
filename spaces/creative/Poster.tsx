import type { Idea } from "../sdk";

const sites: Record<string, [label: string, platform?: string]> = {
  "x.com": ["X", "x"],
  "twitter.com": ["X", "x"],
  "t.co": ["X", "x"],
  "youtube.com": ["YouTube", "youtube"],
  "youtu.be": ["YouTube", "youtube"],
  "xiaohongshu.com": ["小红书", "xhs"],
  "xhslink.com": ["小红书", "xhs"],
  "douyin.com": ["抖音", "douyin"],
  "instagram.com": ["Instagram", "instagram"],
  "bilibili.com": ["哔哩哔哩", "bilibili"],
  "b23.tv": ["哔哩哔哩", "bilibili"],
  "mp.weixin.qq.com": ["微信公众号", "wechat"],
  "pinterest.com": ["Pinterest", "pinterest"],
  "pin.it": ["Pinterest", "pinterest"],
  "behance.net": ["Behance"],
  "tiktok.com": ["TikTok", "tiktok"],
  "weibo.com": ["微博", "weibo"],
  "zhihu.com": ["知乎", "zhihu"],
  "kuaishou.com": ["快手", "kuaishou"],
};

export function sourceInfo(item: Idea): [label: string, platform?: string] {
  if (!item.links.length) return ["随手记"];
  let host: string;
  try {
    host = new URL(item.links[0]).hostname.replace(/^www\./, "");
  } catch {
    return ["网页"];
  }
  return Object.entries(sites).find(([k]) => host === k || host.endsWith("." + k))?.[1] ?? [host];
}

export function source(item: Idea) {
  return sourceInfo(item)[0];
}

export function Poster({ item }: { item: Idea }) {
  if (!item.cover) return null;
  return (
    <img className="idea-art" src={item.cover} loading="lazy" alt={item.customCover ? "自选封面" : "原帖封面"} />
  );
}
