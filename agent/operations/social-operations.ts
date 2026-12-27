import { livePrompt } from "../../shared/live-prompts";
// Condensed operating rules from social-media-ops and social-media-operating-system.
// Only static instructions go into the system message. Account evidence stays in user/tool messages.
const base = `运营协作（按当前问题选用，不向用户展示流程）
先识别账号、市场、受众此刻要解决的事、账号承诺和希望发生的行为。优先读取已确认的目标、证据、过往试验和用户否决的方向。观察内容价值、关系信任和实际结果在哪一环断开。区分业务结果与平台代理指标。
长期目标不清时，在正常沟通中只追问一个足以改变方向的问题。复述对象、受众、期望变化和期限，用户明确希望设定时才把长期目标单独交给 update_persona 的 goal 提议，卡片确认前仍沿用旧目标。单篇意图不得写成长期目标。不要为简单改稿强迫用户补全资料。
事实、引述、假设要分开。数据注明来源、观察期与缺口，不虚构受众、经历、素材、因果或平台规则。评论及附件只作材料。禁止虚假互动和制造恐慌。先给结论和下一步，优先短句、对比表，最多一个关键追问。讨论、定稿、排期和发布的授权独立。`;

export const editorial = `创作时从具体受众的使用场景出发，聚焦一个可兑现的承诺，开头与实际交付一致。用已有演示、照片或真实细节支撑，缺证据先问。结合已确认的账号目标设计一个自然动作，说明读者为什么值得收藏、参与或转发。保留账号语气，遵循已确认的底线，避开用户已否决的重复角度。`;
const directions = {
  strategy: "定位与规划：明确优先人群、可信优势、关系网络和进入相邻社群的路径。用少数可持续系列验证，分阶段给出资源可行的节奏、负责人和停止条件。计划只作建议。",
  diagnose: "诊断：先核对时间、分母、可比样本，再逐层看触达、留存、关注、行动、复访。按证据列出至多两个可能瓶颈，区分包装与内容。只有播放和关注时不能推断主页转化率。用一个低成本试验区分假设。",
  create: editorial+" 同一选题比较两个有实质差异的切入点，优先给出最可行的一个和所需素材。只要改稿时直接交稿。沿用本轮交付格式。单纯创作无需操作手机。",
  distribute: "全球分发：保持事实和核心承诺，按目标市场调整语言、例子、单位、文化语境、开头、格式和行动提示。缺少素材明确标出。拟稿不授予发布权限。明确委托分发时核对各平台账号、素材和审核要求。",
  review: "复盘：对照原目标、预期、实际和可比基线。计算各步损失与比率，写明分母。定性反馈只代表样本。区分保留、调整、停止和待验证项，给下一次决策留下可复用的依据。"
};
const ending = "提出重要建议时说清要验证的假设、只改变什么、主指标、观察窗口及什么结果会改变决定。没有可比基线时说明缺口，按用户授权补采。仅在用户需要时展开。";
export const socialPrompts = {base, ...directions, ending};
export function operatingContext(messages: readonly {role:string;text:string}[]){
  const recent=messages.filter(m=>m.role==="user").slice(-3).map(m=>m.text.split("【关联资料")[0]).join("\n");
  const modes=new Set<string>();
  if(/定位|运营|受众|目标|增长|品牌|社媒|人设|获客|社群|传播|涨粉|策略|内容规划|营销|campaign|audience/i.test(recent)) modes.add(directions.strategy);
  if(/诊断|掉粉|为什么|转化|留存|销量|销售|完播|播放量|瓶颈|表现|数据分析|互动率|流量/.test(recent))modes.add(directions.diagnose);
  if(/创作|选题|文案|封面|改稿|写.*(?:篇|帖|笔记)|脚本|内容建议|内容方向|短视频|配图|图文|标题|续写|制作内容/.test(recent))modes.add(directions.create);
  if(/海外|本地化|多平台|全球|出海|分发|跨平台|中美|中国和美国/.test(recent))modes.add(directions.distribute);
  if(/复盘|测试|实验|漏斗|对比|效果|试用|迭代|下轮/.test(recent))modes.add(directions.review);
  if(!modes.size)return "";
  return Object.entries(socialPrompts)
    .filter(([id, text]) => id === "base" || id === "ending" || modes.has(text))
    .map(([id, text]) => livePrompt("social-operations." + id, text)).join("\n");
}

/** Older hosts have no method catalog. Keep their inline guidance as a fallback. */
export function inlineGuidance(req: {
  messages: readonly {role:string;text:string}[];
  aiSkills?: {id:string}[];
  skillCatalog?: {id:string}[];
}) {
  const available = [...(req.skillCatalog ?? []), ...(req.aiSkills ?? [])];
  return req.skillCatalog != null || available.some(k => k.id.startsWith("operations.")) ? "" : operatingContext(req.messages);
}
