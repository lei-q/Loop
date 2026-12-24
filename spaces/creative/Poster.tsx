import type { Idea } from "../sdk";

export function source(item: Idea) {
  if (!item.links.length) return "随手记";
  let host: string;
  try {
    host = new URL(item.links[0]).hostname.replace(/^www\./, "");
  } catch {
    return "网页";
  }
  const sites: Record<string, string> = {
    "x.com": "X",
    "twitter.com": "X",
    "t.co": "X",
    "youtube.com": "YouTube",
    "youtu.be": "YouTube",
    "xiaohongshu.com": "小红书",
    "xhslink.com": "小红书",
    "douyin.com": "抖音",
    "instagram.com": "Instagram",
    "bilibili.com": "哔哩哔哩",
    "mp.weixin.qq.com": "微信公众号",
    "pinterest.com": "Pinterest",
    "behance.net": "Behance",
    "tiktok.com": "TikTok",
  };
  return Object.entries(sites).find(([k]) => host === k || host.endsWith("." + k))?.[1] ?? host;
}

export function Poster({ item }: { item: Idea }) {
  if (!item.cover) return null;
  return (
    <img className="idea-art" src={item.cover} loading="lazy" alt={item.customCover ? "自选封面" : "原帖封面"} />
  );
}
