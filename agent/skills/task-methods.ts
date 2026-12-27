import { isAccountSkill } from "../phone/phone-target";

export const supportsSkill = ({ id }: { id: string }) =>
  /^conversation\.(operations|learning|platforms|execution)[.]/.test(id) || isAccountSkill(id) ||
  id === "conversation.general.web-search" || id === "conversation.general.prompt-clarifier" || id === "conversation.general.speak-human";

export const scheduleIntent = /定时|定期|每天|每日|每早|每晚|每周|每月|每隔|每.{0,5}(小时|分钟|天|周)|周期|日常|日程|安排|排期|重复|停掉|停用|暂停|恢复|取消|长期|持续|自动养号/;
export const fileMethods = {
  "conversation.execution.wechat-html": /公众号.{0,15}(?:排版|图文版式|html|粘贴|样式预览)|(?:排版|html|粘贴).{0,15}公众号|(?:markdown|md).{0,10}转.{0,5}公众号/i,
  "conversation.execution.docx": /\b(?:docx?|word)\b/i,
  "conversation.execution.pdf": /\bpdf\b/i,
  "conversation.execution.pptx": /\b(?:pptx?|powerpoint)\b|演示文稿|幻灯片/i,
  "conversation.execution.xlsx": /\b(?:xlsx?|excel|csv)\b|电子表格|工作簿/i,
  "conversation.execution.session-cleaner": /\bjsonl\b|(?:整理|清洗|导出|回顾|查找|提取).{0,12}(?:会话|聊天记录|历史对话|上次讨论)|(?:会话|聊天记录).{0,10}(?:清洗|去重|导出|转成)|流式快照去重/i,
};

export function fileMethodIds(text: string, picked: { id: string }[] = []) {
  return Object.entries(fileMethods)
    .filter(([id, pattern]) => picked.some(k => k.id === id) || pattern.test(text))
    .map(([id]) => id);
}

// Prefer the first requested stage. The catalog remains available for later stages.
export function editorialMethod(text: string): string | undefined {
  const q = text.split(/【关联资料|\n（附件：|\x60\x60\x60/)[0].trim();
  if (!q || q.startsWith("（系统通知")) return;
  for (const clause of q.split(/[。！？\n]|[，,](?=再|然后|最后|不要|不用|无需|别|只|先别)|然后|接下来/)) {
    const part = clause.replace(/\s+/g, "");
    if (/^(?:请|先|暂时)?(?:不要|不用|无需|别|禁止)/.test(part)) continue;
    if (/(?:文稿|稿子|草稿|原稿|稿件|这段|文案|文章|口播).{0,22}(?:共鸣|打动不了|没打中|无感|没感觉|代入感|读者.{0,6}没反应)|(?:诊断|分析|检查).{0,12}(?:共鸣|代入感)|为什么.{0,8}(?:没|不).{0,4}共鸣/.test(part)
        && !/已发布|发出去|上线后|播放量|完播率|传播数据/.test(part)) return "conversation.operations.resonance-review";
    if (/(?:封面(?:文字|文案|标题|大字)|冷开场|标题.{0,8}(?:封面|开头))|(?:写|拟|改|优化|选|给|压缩|调整|重排|取|想|做).{0,18}(?:标题|开头|开场白|前[三十\d]+秒)|(?:标题|开头).{0,6}(?:改|压|怎么写|怎么选)/.test(part)
        && !/标题(?:行|栏|样式|格式|级别)|(?:文档|表格|网页|PPT|Word).{0,6}标题|(?:做|制作|导出|生成).{0,16}(?:动画|动效|mp4)|(?:行|文件名|字符串)开头/i.test(part)) return "conversation.operations.title-cover-intro";
    if (fileMethods["conversation.execution.wechat-html"].test(part)) return "conversation.execution.wechat-html";
    if (/(?:说人话|太像?AI了|客服腔|像机器人|口语一点|去掉?AI味|太生硬|像我平时说话)|(?:写|回|拟|改|要一段).{0,12}(?:微信消息|微信文字|一条微信|条微信|群聊开场|私信|给客户的回复|顾客回复)|(?:消息|回复|私信|微信).{0,10}(?:改一改|改一下|自然些|自然点|更自然|口语化)/i.test(part)
        && !/公众号(?:文章|长文)|产品说明|技术文档|检测报告|微信公众/.test(part)) return "conversation.general.speak-human";
  }
}

/** Only the user's current request selects a method. File contents and linked material are data. */
export function initialMethod(text: string): string | undefined {
  const q = text.split(/【关联资料|\n（附件：|\x60\x60\x60/)[0].trim();
  if (!q || q.startsWith("（系统通知")) return;
  const rewrite = /(?:写|改|优化|生成|整理|完善|打磨|设计|变成|转成|梳理).{0,20}(?:提示词|\bprompt\b)|(?:提示词|\bprompt\b).{0,10}(?:改写|优化|完善|打磨)/i;
  const clarify = /(?:梳理|整理|澄清|复述).{0,8}(?:需求|我的意思|我要什么)|你没理解|我刚才说过|不是这个意思/;
  const unclearGoal = /(?:性能|体验|效果|质量).{0,6}(?:搞好|弄好|优化|改进)(?:点|一点|一下)|(?:方案|技术|产品|工具).{0,10}(?:怎么选|哪(?:种|个|款)(?:更好|合适|更适合))/;
  if (rewrite.test(q) || clarify.test(q) || unclearGoal.test(q)) return "conversation.general.prompt-clarifier";
  const editorial = editorialMethod(q);
  if (editorial) return editorial;
  const ids = fileMethodIds(q);
  if (ids.length === 1 && /写|改|做|看|读|制作|生成|提取|检查|分析|汇总|总结|核对|填写|清洗|整理|回顾|查找|合并|拆分|编辑|创建|排版|导出|转换|转成|去重|修订|更新|美化|设计/.test(q))
    return ids[0];
}
