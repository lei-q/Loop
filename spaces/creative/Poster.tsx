import type { Idea } from "../sdk";

const sites: Record<string, [label: string, platform?: string]> = {
  "github.com": ["GitHub"],
  "raw.githubusercontent.com": ["GitHub"],
  "skills.sh": ["skills.sh"],
  "clawhub.ai": ["ClawHub"],
  "x.com": ["X", "x"],
  "twitter.com": ["X", "x"],
  "t.co": ["X", "x"],
  "youtube.com": ["YouTube", "youtube"],
  "youtu.be": ["YouTube", "youtube"],
  "xiaohongshu.com": ["小红书", "xhs"],
  "xhslink.com": ["小红书", "xhs"],
  "iesdouyin.com": ["抖音", "douyin"],
  "rednote.com": ["小红书", "xhs"],
  "bilibili.tv": ["哔哩哔哩", "bilibili"],
  "douyin.com": ["抖音", "douyin"],
  "instagram.com": ["Instagram", "instagram"],
  "bilibili.com": ["哔哩哔哩", "bilibili"],
  "b23.tv": ["哔哩哔哩", "bilibili"],
  "mp.weixin.qq.com": ["微信公众号", "wechat"],
  "channels.weixin.qq.com": ["视频号", "channels"],
  "weixin.qq.com": ["微信", "wechat"],
  "douban.com": ["豆瓣", "douban"],
  "toutiao.com": ["今日头条", "toutiao"],
  "reddit.com": ["Reddit", "reddit"],
  "linkedin.com": ["LinkedIn", "linkedin"],
  "facebook.com": ["Facebook", "facebook"],
  "threads.net": ["Threads", "threads"],
  "threads.com": ["Threads", "threads"],
  "bsky.app": ["Bluesky", "bluesky"],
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
    const url = new URL(item.links[0]);
    if (url.hostname === "weixin.qq.com" && url.pathname.startsWith("/sph/")) return ["视频号", "channels"];
    host = url.hostname.replace(/^www\./, "");
  } catch {
    return ["网页"];
  }
  return Object.entries(sites).find(([k]) => host === k || host.endsWith("." + k))?.[1] ?? [host];
}

export function source(item: Idea) {
  return sourceInfo(item)[0];
}

export function project(item: Idea) {
  const link = item.links[0] ?? "";
  const fallback = link.match(/^https?:\/\/(?:www\.)?github\.com\/(?!orgs\/|users\/|topics\/|features\/|marketplace\/|settings\/|sponsors\/|collections\/|login\/|search\/)([\w.-]+\/[\w.-]+)(?:[/?#]|$)/i);
  const repo = item.info ? item.info.repository : fallback?.[1]?.replace(/\.git$/, "");
  const skill = item.info?.skill || /\/SKILL\.md(?:[?#]|$)/i.test(link)
    || /^https?:\/\/(?:www\.)?(?:skills\.sh|clawhub\.ai)\/[^/]+\/[^/?#]+/i.test(link)
    || (repo && /\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*skills\//i.test(link));
  return { repo, skill };
}

export function categories(item: Idea) {
  const { repo, skill } = project(item);
  return [source(item), ...(repo ? ["GitHub 项目"] : []), ...(skill ? ["Skills"] : [])];
}

export function Poster({ item }: { item: Idea }) {
  if (!item.cover) return null;
  return (
    <img className="idea-art" src={item.cover} loading="lazy" alt={item.customCover ? "自选封面" : "原帖封面"} />
  );
}
