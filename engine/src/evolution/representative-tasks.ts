import { rankedRequest } from "../execution/ranked-results.ts";
import { templateKey, templateOf } from "../knowledge/playbook.ts";

import { catalog } from "../../../shared/representative-tasks.ts";

export function representativeTask(app: string, task: string): string | null {
  if (typeof task !== "string" || !task || !Object.hasOwn(catalog, app)) return null;
  const text = templateKey(templateOf(task).template);
  if (/发送|发布|下单|支付|加购|购买|删除|回复|转发|不要搜|不搜|别搜|禁止搜/.test(text)) return null;
  if (app === "com.tencent.mm") {
    if (!/搜|查找/.test(text)) return null;
    if (text.includes("聊天记录")) return "查找聊天记录";
    return text.includes("联系人") ? "搜索联系人" : null;
  }
  if (app === "com.sankuai.meituan") {
    if (/商品详情|商品规格/.test(text)) return "查看商品详情";
    if (/商品列表|菜单|商品分类/.test(text)) return "查看商品列表";
    return /搜|查找/.test(text) && /店铺|商家|门店/.test(text) ? "搜索商家" : null;
  }
  const ranked = rankedRequest(task);
  const requested = text.replace(/(?:不要|禁止|勿|别)(?:点赞|评论|关注)/g, "");
  if (/点赞(?!数|量)|关注(?!数|、|，|和)|评论区发/.test(requested)) return null;
  if (app === "com.ss.android.ugc.aweme" && /(?:刷|浏览|滑动).*推荐视频/.test(text)) return "浏览推荐视频";
  if (ranked?.kind === "评论" || /(?:读|看|列出).*评论|评论.*(?:读|看|列出)/.test(text)) {
    return app === "com.xingin.xhs" ? "读取笔记评论" : "读取视频评论";
  }
  if (app === "com.xingin.xhs") {
    if (ranked?.kind === "笔记") return "整理笔记列表";
    if (text.includes("粉丝") && /获赞|收藏/.test(text)) return "读取个人数据";
  } else {
    if (ranked?.kind === "视频") return "整理视频列表";
    if (text.includes("主页") && /账号|粉丝/.test(text)) return "查看账号主页";
  }
  return /搜索“\{参数\}”|搜索结果页/.test(text) ? "搜索并查看结果" : null;
}
