import { editorialMethod, fileMethodIds, scheduleIntent } from "./task-methods";
import { asksWarmup } from "../phone/phone-target";
import { videoRequest } from "../computer/capabilities";
import type { ChatRequest } from "../planner/chat";
import { coordinationRules } from "../prompts/coordination";

export function skillCoordination(req: ChatRequest) {
  const picked = req.aiSkills ?? [];
  const rules: (keyof typeof coordinationRules)[] = [];
  if (picked.length || req.skillCatalog?.length) rules.push("skill-coordination");
  if (req.threadId && req.researchEpoch != null && (!req.wake || req.wake.completed?.length)) rules.push("account-research");
  // Final receipts retain evidence and research instructions, never new work.
  if (req.wake?.last) return rules.map(id => ({ id, text: coordinationRules[id] }));
  const recent = req.messages.slice(-16);
  const userTurns = recent.filter(m => m.role === "user" && !m.text.startsWith("（系统通知"))
    .map(m => m.text.split(/【关联资料|\n（附件：/)[0].trim());
  const instructions = userTurns.join("\n");
  if ((picked.some(k => k.id === "conversation.operations.ongoing-operations") ||
       req.skillCatalog?.some(k => k.id === "conversation.operations.ongoing-operations")) &&
      /经营|运营|接管账号|每周|每月|长期|持续|复盘|继续计划|暂停计划|交给你负责/.test(instructions)) {
    rules.push("ongoing-operations");
  }
  const available = (id: string) => picked.some(k => k.id === id) || req.skillCatalog?.some(k => k.id === id);
  const latest = userTurns.at(-1) ?? "";
  if (!req.wake && available("conversation.execution.automation") &&
      (req.sma?.repeating || scheduleIntent.test(latest) || picked.some(k => k.id === "conversation.execution.automation"))) rules.push("automation");
  if (!req.wake && fileMethodIds(latest, picked).some(available)) rules.push("file-work");
  const editorial = editorialMethod(latest);
  const selectedEditorial = picked.some(k => ["conversation.operations.resonance-review", "conversation.operations.title-cover-intro", "conversation.general.speak-human", "conversation.execution.wechat-html"].includes(k.id));
  if (!req.wake && (selectedEditorial || (editorial && available(editorial)))) rules.push("editorial-work");
  if (!req.wake && available("conversation.operations.directional-browsing") &&
      (asksWarmup(latest) || (req.sma?.repeating && asksWarmup(userTurns.at(-2) ?? "")) || picked.some(k => k.id === "conversation.operations.directional-browsing"))) {
    rules.push("directional-browsing");
  }
  const recentVideo = userTurns.slice(-4,-1).some(videoRequest) || !!req.latestComputer?.video;
  if (available("conversation.execution.video-production") &&
      (picked.some(k => k.id === "conversation.execution.video-production") || videoRequest(latest) ||
        (/^(就按|确认|开始|继续|照这个|按这个|把字幕|改成|再剪|换个|上一版|(?:加|配|补|换|去掉|把).{0,8}音效)/.test(latest) && recentVideo))) {
    rules.push("video-production");
  }
  if (!req.wake && available("conversation.learning.skill-improvement") && /复盘|经验|总结做法|反复|以后都|下次记住|每次都|又错了|改进方法|学习流程|新流程|新方法|推广流程|替换流程|离线回放|只读试用/.test(latest)) {
    rules.push("feedback-review");
  }
  const usedCopy = recent.some(m => m.role === "loop" && m.calls?.some(c =>
      c.name === "use_skill" && !c.isError && c.args && typeof c.args === "object" &&
      "id" in c.args && c.args.id === "conversation.general.xhs-copy"));
  // A search result or a request to read notes does not start manuscript review.
  const writing = /文案|选题|写.{0,12}(篇|帖|笔记)|改稿|成稿|定稿|创作|润色|起草/;
  const followUp = /^(确认|好|行|可以|继续|选|第|就|用|按|不要|跳过|改|再|帮我检查|这版|定了|短点|长点|同意|检查)/.test(latest) &&
    !/养号|刷推荐|读数据|查看笔记|浏览笔记|同步资料/.test(latest);
  if (!req.wake && (picked.some(k => k.id === "conversation.general.xhs-copy") ||
      ((writing.test(latest) || followUp) && (usedCopy ||
        (/小红书|\bxhs\b/i.test(instructions) && writing.test(instructions)))))) {
    rules.push("xhs-copy-review");
  }
  return rules.map(id => ({ id, text: coordinationRules[id] }));
}
