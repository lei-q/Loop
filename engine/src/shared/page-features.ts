export type AppEnvironment = { version: string; locale: string };
export type Layout = "portrait" | "landscape" | "square" | "unknown";
export interface VerifiedEnvironment {
  appVersion: string;
  locale: string;
  layout: Layout;
  verifiedAt: number;
  runId: string;
}

export type Region = "left" | "right" | "bottom" | "top" | "main";

// 只记应用公共界面词，用户输入、联系人、页面正文和坐标均不进入特征。
export const ANCHORS = ["首页", "我", "我的", "搜索", "设置", "通用设置", "菜单", "返回", "搜索历史",
  "综合", "视频", "用户", "直播", "推荐", "消息", "笔记", "评论", "收藏", "赞过", "分类", "外卖", "购物车", "通讯录"] as const;
type Anchor = typeof ANCHORS[number];

export interface PageFeatures {
  layout: Layout;
  anchors: Anchor[];
  containers: Region[];
  input: boolean;
  dynamic: boolean;
}

export function layoutOf(screen: { width: number; height: number } | undefined): Layout {
  if (!screen) return "unknown";
  if (screen.width === screen.height) return "square";
  return screen.width > screen.height ? "landscape" : "portrait";
}

export function scrollRegion([l, t, r, b]: readonly [number, number, number, number], screen: { width: number; height: number }): Region {
  if (r <= screen.width * 0.45) return "left";
  if (l >= screen.width * 0.15 && r > screen.width * 0.75) return "right";
  if (t >= screen.height * 0.3) return "bottom";
  if (b <= screen.height * 0.4) return "top";
  return "main";
}
