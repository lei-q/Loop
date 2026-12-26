/**
 * app profile（P1-5）：按包名保存界面约定——哪些词是「并排的栏目标签」、页面类型、入口别名。
 *
 * 这些东西是 app 知识，不该写死在安全治理的宪法规则里：治理只负责「按配置判断」，
 * 具体是哪几个词交给这里。没有配置的 app 走空表，即不做栏目豁免（宁可多拦）。
 */

export interface AppProfile {
  app: string;
  /** 并排显示的栏目标签（真机：小红书「我」页的 笔记 / 评论 / 收藏 / 赞过）。 */
  sectionTabs: string[];
}

/** 随客户端发布的页面语义基线。控件语义或受控特征表变化时独立递增。 */
export const KNOWLEDGE_BASELINE = "kv-1";

/** 微信从第二版开始用完整控件树排除聊天和不明输入页。其他应用保留已有证据分组。 */
export function knowledgeBaseline(app?: string): string {
  return app === "com.tencent.mm" ? "kv-2" : KNOWLEDGE_BASELINE;
}

/** 随包发布的默认 profile：只放已经真机验证过的。 */
export const DEFAULT_PROFILES: readonly AppProfile[] = [
  { app: "com.xingin.xhs", sectionTabs: ["笔记", "评论", "收藏", "赞过"] },
];

export class AppProfiles {
  private readonly byApp = new Map<string, AppProfile>();

  constructor(profiles: readonly AppProfile[] = []) {
    for (const p of DEFAULT_PROFILES) this.byApp.set(p.app, { app: p.app, sectionTabs: [...p.sectionTabs] });
    // 知识库里的配置覆盖默认值：app 改版后改配置，不用改代码
    for (const p of profiles) this.byApp.set(p.app, { app: p.app, sectionTabs: [...p.sectionTabs] });
  }

  sectionTabs(app: string | null): readonly string[] {
    if (!app) return [];
    return this.byApp.get(app)?.sectionTabs ?? [];
  }

  list(): AppProfile[] {
    return [...this.byApp.values()].map((p) => ({ app: p.app, sectionTabs: [...p.sectionTabs] }));
  }
}
