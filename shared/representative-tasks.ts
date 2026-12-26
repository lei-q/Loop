/** 固定任务清单独立于本机已学会的模板。分类只用于统计，不能据此选择动作。 */
export const catalog: Record<string, readonly string[]> = {
  "com.xingin.xhs": ["搜索并查看结果", "整理笔记列表", "读取个人数据", "读取笔记评论"],
  "com.ss.android.ugc.aweme": ["搜索并查看结果", "整理视频列表", "查看账号主页", "读取视频评论", "浏览推荐视频"],
  "com.sankuai.meituan": ["搜索商家", "查看商品列表", "查看商品详情"],
  "com.tencent.mm": ["搜索联系人", "查找聊天记录"],
};

export function representativeTasks(app: string) {
  return (Object.prototype.hasOwnProperty.call(catalog, app) ? catalog[app]! : []).map((name) => ({
    name,
    tasks: 0,
    passed: 0,
    independent: 0,
  }));
}
