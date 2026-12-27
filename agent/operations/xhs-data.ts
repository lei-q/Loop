import type { ChatRequest } from "../planner/chat";
import { accountApp, xhsApp } from "../phone/phone-target";
import platforms from "../../src/loop/platforms.json";

// Only these short, static fragments can reach the model. Keep the handbook,
// examples and debugger outside the agent entry point and the public skill tree.
import builtIn from "./xhs-guidance.json";
export type XhsRoute = keyof typeof builtIn;
export type XhsGuide = Record<XhsRoute, { hint: string; phrases: string[] }>;
export const xhsGuide: XhsGuide = builtIn;
type Input = Pick<ChatRequest, "messages" | "accounts" | "mentions" | "sma" | "wake">;
const question = (text: string) => text.split(/【关联资料|\n（附件：/u, 1)[0].trim();
const xhs = /小红书|\bxhs\b|xiaohongshu|com\.xingin\.xhs/i;
const otherNames = platforms.filter(p => p.package !== xhsApp && p.name.length > 1)
  .map(p => p.name.toLowerCase());
function otherApp(s: string) {
  const lower = s.toLowerCase();
  return otherNames.some(name => lower.includes(name)) || /微信|视频号|\b(?:X|IG|douyin)\b/i.test(s);
}
const excluded = /(?:不要|不是|不用|别|不)\s*(?:再|看|用|打开|查|去)*\s*小红书/;
const metrics = /数据|指标|表现|粉丝|多少个?粉|涨粉|增粉|掉粉|涨了多少|掉了多少|取关|净增|新增关注|获赞|点赞数|几个赞|赞评藏|收藏数|评论数|多少个?(?:赞|收藏|评论|点赞)|阅读量|阅读数|播放量|曝光|流量|限流|点击率|观看数|观看量|完播|留存|互动率|复盘|周报|月报/;
const competitor = /竞品|对标|同行|别人|他人|其他博主|这位博主|对手|[他她]的(?:账号|主页|笔记)/;
const refresh = /(?:刷新|同步|更新).*(?:运营空间|内容表现页)|(?:运营空间|内容表现页).*(?:刷新|同步|更新)/;
const creative = /(?:写|改写|润色|起草|创作|生成|设计).*(?:文案|脚本|标题|教程|攻略|笔记|回复)|(?:文案|脚本|标题|教程|攻略)怎么写/;
const interaction = /(?:回复|发送|私信|感谢|关注|邀请|联系)(?:给|一下)?(?:我的|这位|新)?粉丝|粉丝群|评论区互动/;

function classify(q: string): XhsRoute {
  if (competitor.test(q)) return "public";
  if (refresh.test(q)) return "refresh";
  if (/[这那某单每上][篇条]|[这那]个(?:笔记|作品|视频)|最新一[篇条]|第[一二三四五六七八九十\d]+[篇条]/.test(q)) return "note";
  if (/复盘|周报|月报|周总结|月总结/.test(q)) return "review";
  if (/涨粉|增粉|掉粉|取关|净增|新增|增长|变化|趋势|涨了|掉了|多了|少了|对比|创作者中心|粉丝来源|粉丝画像|账号流量/.test(q)) return "trend";
  if (/近\s*[一二三四五六七八九十\d]+\s*[天周月日]|昨天|本周|这周|上周|本月|上月|上个月|过去/.test(q)) return "trend";
  if (/限流|点击率|完播|留存|曝光|流量|互动率/.test(q)) return "note";
  if (/笔记|作品|视频|表现|赞评藏|评论数|收藏数|阅读|播放量/.test(q)) return "overview";
  return /粉丝|多少个?粉|获赞|多少个?赞/.test(q) ? "profile" : "overview";
}

// A hint never selects a tool or grants access. Use the same explicit account
// mention for @accounts and account-owned threads. Never infer from inventory.
export const xhsPreamble = "小红书数据判断，仅供本轮参考，不复述内部规则。遵守用户指定的来源和范围。先核对账号、时间和已有数据，足够就停。查询不授权采集，缺失不当零。";
export function xhsDataAdvice(r: Input, guide: XhsGuide = xhsGuide) {
  const skip = (reason: string) => ({ route: null, reason, hint: "" } as const);
  const last = r.messages.at(-1);
  if (r.wake || last?.role !== "user" || last.text.startsWith("（系统通知")) return skip("automatic");
  if (r.sma?.metricsScope) return skip("scoped-collection");
  const q = question(last.text);
  if (!q || excluded.test(q) || otherApp(q) || (r.sma?.app && r.sma.app !== xhsApp)) return skip("other-target");
  if (creative.test(q) || interaction.test(q) || /怎么涨粉|如何涨粉|涨粉策略|涨粉方案/.test(q)) return skip("non-query");

  const tagged = (r.mentions ?? []).filter(m => m.kind === "account");
  if (tagged.some(m => accountApp(r.accounts.find(a => a.id === m.id)?.platform) !== xhsApp))
    return skip("ambiguous-account");
  let reason = xhs.test(q) ? "platform" : tagged.length ? "account" : r.sma?.app === xhsApp ? "script" : "";
  const previous = r.messages.findLast((m, index) => index < r.messages.length - 1 && m.role === "user");
  const prior = question(previous?.text ?? "");
  const followUp = /^(?:那|再看看|再查|还有|昨天呢|上周呢|这周呢|今天呢|最近呢|为什么|怎么回事)/.test(q)
    && !q.includes("@") && metrics.test(prior) && !otherApp(prior) && !excluded.test(prior)
    && !creative.test(prior) && !prior.startsWith("（系统通知");
  if (!reason && followUp && xhs.test(prior)) reason = "follow-up";
  if (!reason) return skip("no-platform");
  const period = followUp && /^(?:那)?(?:昨天|上周|这周|今天|最近|上个月|上月)呢[？?]?$/.test(q);
  const publicReview = competitor.test(q) && /看看|分析|怎么样|如何/.test(q);
  if (!metrics.test(q) && !publicReview && !refresh.test(q) && !period) return skip("non-query");
  const stillPublic = reason === "follow-up" && competitor.test(prior) && !/我的|我自己|本人|本账号/.test(q);
  const base = stillPublic ? "public" : classify(period ? prior + " " + q : q);
  // Literal phrases may refine an existing data query. Never switch to/from
  // public-only research or a write-back flow. Ambiguous matches keep the default.
  const refinements = (["profile","overview","trend","note","review"] as const)
    .filter(key => guide[key].phrases.some(phrase => phrase && q.includes(phrase)));
  // Account-level keywords must not override a specific post or a requested report.
  const protectedScope = base === "public" || base === "refresh" || base === "note" || base === "review";
  const route = !protectedScope && refinements.length === 1 ? refinements[0] : base;
  const hint = xhsPreamble
    + guide[route].hint;
  return { route, reason, hint };
}
