import { videoRequest } from "../computer/capabilities";
import type { ChatRequest } from "../planner/chat";
import { coordinationRules } from "../prompts/coordination";

export function skillCoordination(req: ChatRequest) {
  const picked = req.aiSkills ?? [];
  const rules: (keyof typeof coordinationRules)[] = [];
  if (picked.length || req.skillCatalog?.length) rules.push("skill-coordination");
  if (req.threadId && req.researchEpoch != null && (!req.wake || req.wake.completed?.length)) rules.push("account-research");
  const recent = req.messages.slice(-16);
  const userTurns = recent.filter(m => m.role === "user" && !m.text.startsWith("（系统通知"))
    .map(m => m.text.split(/【关联资料|\n（附件：/)[0].trim());
  const instructions = userTurns.join("\n");
  if ((picked.some(k => k.id === "operations.ongoing-operations") ||
       req.skillCatalog?.some(k => k.id === "operations.ongoing-operations")) &&
      /经营|运营|接管账号|每周|每月|长期|持续|复盘|继续计划|暂停计划|交给你负责/.test(instructions)) {
    rules.push("ongoing-operations");
  }
  const available = (id: string) => picked.some(k => k.id === id) || req.skillCatalog?.some(k => k.id === id);
  const latest = userTurns.at(-1) ?? "";
  const recentVideo = userTurns.slice(-4,-1).some(videoRequest) || !!req.latestComputer?.video;
  if (available("execution.video-production") &&
      (picked.some(k => k.id === "execution.video-production") || videoRequest(latest) ||
        (/^(就按|确认|开始|继续|照这个|按这个|把字幕|改成|再剪|换个|上一版)/.test(latest) && recentVideo))) {
    rules.push("video-production");
  }
  if (!req.wake && available("learning.skill-improvement") && /复盘|经验|总结做法|反复|以后都|下次记住|每次都|又错了/.test(latest)) {
    rules.push("feedback-review");
  }
  const usedCopy = picked.some(k => k.id === "xhs-copy") ||
    recent.some(m => m.role === "loop" && m.calls?.some(c =>
      c.name === "use_skill" && !c.isError && c.args && typeof c.args === "object" &&
      "id" in c.args && c.args.id === "xhs-copy"));
  if (usedCopy || (/小红书|\bxhs\b/i.test(instructions) &&
      /文案|笔记|选题|写.{0,12}(篇|帖)|改稿|成稿|定稿|图文/.test(instructions))) {
    rules.push("xhs-copy-review");
  }
  return rules.map(id => ({ id, text: coordinationRules[id] }));
}
