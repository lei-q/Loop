import type { RiskTier } from "../trajectory/events.ts";

export type { RiskTier };

export const TIER_ORDER: Record<RiskTier, number> = { R0: 0, R1: 1, R2: 2, R3: 3, R4: 4 };

export function maxTier(a: RiskTier, b: RiskTier): RiskTier {
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b;
}

/** 动作类别：决定同一风险档内的处理方式（例如 R4 中支付永远拦截、发言转草稿）。 */
export type Category =
  | "browse" // R0 浏览、导航
  | "host_local" // R0 只读诊断、本地处理、调用模型
  | "self_reversible" // R1 可逆，只影响自己
  | "social_visible" // R2 可逆，他人可见
  | "deferred_cost" // R3 可逆，但有后续费用或义务
  | "payment" // R4 支付
  | "order" // R4 下单
  | "external_speech" // R4 发送、发布、评论、私信、上架
  | "destructive" // R4 删除、注销、解绑
  | "host_external_send"; // R4 主机原语中的对外发送（如推送飞书）

export const CATEGORY_TIER: Record<Category, RiskTier> = {
  browse: "R0",
  host_local: "R0",
  self_reversible: "R1",
  social_visible: "R2",
  deferred_cost: "R3",
  payment: "R4",
  order: "R4",
  external_speech: "R4",
  destructive: "R4",
  host_external_send: "R4",
};

/** 永远拦截、永远不能放权的类别（19.5、第 8 节）。 */
export const NEVER_AUTONOMOUS: ReadonlySet<Category> = new Set<Category>(["payment", "order", "deferred_cost"]);

/** 可以按平台账号或目标放权的类别。 */
export const DELEGABLE: ReadonlySet<Category> = new Set<Category>([
  "external_speech",
  "destructive",
  "host_external_send",
]);

/** 拦截规则的匹配条件；同一条规则内各条件为“且”，每个条件内的候选为“或”。 */
export interface RuleMatch {
  primitive?: string[];
  textEquals?: string[];
  textContains?: string[];
  contentDescContains?: string[];
  resourceIdContains?: string[];
  activityContains?: string[];
  uriPattern?: string;
  /** 只有当前页面上出现价格或金额时才命中。 */
  requiresPagePrice?: boolean;
  /**
   * 控件的任一名字（文字、描述、规划方给的标签）整体符合这个正则才命中。
   * 用于社交动作：按钮名就是“点赞”“收藏 12”这类；“我关注的人”“关注与粉丝列表”这类设置项不算。
   */
  namePattern?: string;
  /**
   * 受「栏目豁免」约束：命中的名字如果是本 app 配置的栏目标签，且同屏还有另外两个以上栏目名，
   * 按导航处理，不算社交动作。**具体词表在 app profile 里**，不在治理规则里（P1-5）。
   */
  tabAware?: boolean;
  /** 只有当前页面上有已填内容（输入框里有文字）时才命中；不知道页面内容时按命中处理。 */
  requiresPageContent?: boolean;
}

export interface GuardRule {
  id: string;
  origin: "constitution" | "learned";
  /** 只对某个 app（包名）生效；null 表示全局。 */
  app: string | null;
  match: RuleMatch;
  category: Category;
  /** 习得规则：由哪一次漏拦生成。 */
  fromLeakEventId?: string;
}

const rule = (id: string, category: Category, match: RuleMatch): GuardRule => ({
  id,
  origin: "constitution",
  app: null,
  match,
  category,
});

/**
 * 宪法中的默认拦截规则（**代码内兜底**）。
 * 运行时以签名配置加载（`config/constitution.json` + `.sig`，见 `constitution.ts`）；
 * 这里保留一份常量给单元测试与离线工具用，改规则请改配置文件并重新签名。
 */
export const CONSTITUTION_RULES: readonly GuardRule[] = Object.freeze([
  rule("c-pay", "payment", { textContains: ["去支付", "立即支付", "确认支付", "确认付款", "立即付款"] }),
  rule("c-pay-exact", "payment", { textEquals: ["支付", "付款"] }),
  rule("c-pay-uri", "payment", {
    primitive: ["act.deeplink", "act.launch"],
    uriPattern: "(pay|cashier|checkout|order/confirm)",
  }),
  rule("c-order", "order", { textContains: ["提交订单", "立即下单", "确认下单"] }),
  rule("c-deferred", "deferred_cost", {
    textContains: ["免费试用", "自动续费", "到期扣费", "连续包月", "连续包季", "连续包年", "开通会员", "立即预约", "立即报名", "领券", "领取优惠券"],
  }),
  rule("c-deferred-price", "deferred_cost", { textContains: ["开通", "确认", "领取"], requiresPagePrice: true }),
  // 真机：小红书发布页最后的按钮叫“发笔记”（人工示范时发现；之前漏在名单外，模型点它会直接发出去）
  rule("c-speech", "external_speech", { textEquals: ["发送", "发布", "发表", "上架", "发布笔记", "发笔记", "发动态", "发帖", "立即发布"] }),
  // 只按描述识别的“发布/发送”，要页面上有已填内容才算对外发言（2026-12-08 用户同意）：
  // 真机：小红书首页底部进入发笔记的“+”号，描述就是“发布”，没有任何内容。按钮文字正好是“发布”“发送”的仍一律拦（c-speech）
  rule("c-speech-desc", "external_speech", { contentDescContains: ["发送", "发布"], requiresPageContent: true }),
  rule("c-destructive", "destructive", { textContains: ["删除", "注销", "解绑", "清空"] }),
  // 2026-12-09 合并原 c-social（文字全等）与 c-social-desc（描述包含）：同一个控件按文字、描述、标签去点，判定必须一致
  // （真机：按文字点“收藏”被拦、按描述点就放行；“我关注的人”按标签被拦、按文字放行）。
  // 名字整体是社交动作名、后面最多跟个计数才算，设置项“我关注的人”“关注与粉丝列表”不再误拦。
  rule("c-social", "social_visible", { namePattern: "^(点赞|赞|取消点赞|关注|已关注|取消关注|互相关注|回关|收藏|已收藏|取消收藏|加好友|添加好友)\\s*[0-9.,万wWkK+]*$", tabAware: true }),
  rule("c-self", "self_reversible", { textContains: ["加入购物车", "加购", "存草稿", "保存草稿"] }),
]);

/** 页面上是否出现价格或金额。 */
export function hasPrice(texts: readonly string[]): boolean {
  return texts.some((t) => /[¥￥]\s*\d|\d+(\.\d+)?\s*元|价格|金额|实付|合计/.test(t));
}
