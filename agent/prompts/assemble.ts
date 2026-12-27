import { fileMethodIds, scheduleIntent } from "../skills/task-methods";
import { livePrompt } from "../../shared/live-prompts";
import { decisionMaking } from "../../shared/decision-making";
import { inlineGuidance } from "../operations/social-operations";
import { xhsDataAdvice } from "../operations/xhs-data";
import type { ChatRequest } from "../planner/chat";
import { isAccountSkill, phoneTarget, xhsApp } from "../phone/phone-target";
import type { Capability } from "../planner/capabilities";
import type { Mode } from "../planner/chat-context";
import { focusedSystem } from "./modes";
import { coordinationRules } from "./coordination";
import { skillCoordination } from "../skills/skill-coordination";
import { access, fullAccess, goalMode, identity, smaPriority } from "./core";
import { modules } from "./modules";

export const expandNote = "缺少工具或说明时，用 load_capabilities 按组补载后继续。";
export const selectionNote = "用户选择了以下技能。按当前阶段选用，回答格式和授权范围不变。";
export const promptInventory = {
  identity, "decision-making": decisionMaking, access, smaPriority, goalMode, fullAccess, ...modules, ...coordinationRules,
};
type Module = keyof typeof modules;
type Part = { id: string; text: string; selected?: boolean; source?: string; reason?: string };
const base: Part[] = [
  { id: "identity", text: identity, source:"agent/prompts/core.ts" },
  { id: "decision-making", text: decisionMaking, source:"shared/decision-making.ts" },
  { id: "access", text: access, source:"agent/prompts/core.ts" },
];
const part = (id: Module): Part => ({ id, text: modules[id], source: "agent/prompts/modules.ts" });
const render = (parts: Part[]) => parts.map(p => p.text).join("\n\n");

export const catalogHeader = `# 对话技能
根据需要用 use_skill 读取相关方法，参考文件用 skill_file 按需取用。研究同行、对标账号时选同行研究。诊断先检查本号数据，外部对照能改变判断时再研究同行。`;
export function skillCatalogText(cat: NonNullable<ChatRequest["skillCatalog"]>): string {
  if (!cat.length) return "";
  return `${livePrompt("catalog",catalogHeader)}
${cat.map(k => `- ${k.id}「${k.name}」：${k.description || "（没有描述）"}`).join("\n")}`;
}

function guidance(req: ChatRequest): Part[] {
  const picked = req.aiSkills ?? [];
  const parts: Part[] = skillCoordination(req);
  if (!req.wake) {
    parts.unshift({ id: "social-operations", text: inlineGuidance(req), source:"agent/operations/social-conversation.operations.ts" });
  }
  if (picked.length) {
    if (picked.some(k => !k.automatic)) parts.push({ id: "selection", text: selectionNote });
    for (const k of picked) parts.push({ id: k.id, text: `## ${k.name}\n${k.instructions.trim()}`, selected: true });
  }
  return parts.filter(p => p.text);
}

function matching(req: ChatRequest, reasons: Map<Capability,string>): Set<Capability> {
  const turns = req.messages.filter(m => m.role === "user" && !m.text.startsWith("（系统通知"))
    .slice(-3).map(m => m.text.split(/【关联资料|\n（附件：/u)[0].trim());
  const latest = turns.at(-1) ?? "";
  const followUp = req.wake || req.plan?.trim() || /^(?:好[的呀]?|行|可以)[。！!]*$|^(?:继续|确认|就按|接着|改成|再来|同意|第二|按上面)/.test(latest);
  const recent = followUp ? turns.join("\n") : latest;
  const ids = new Set<Capability>();
  function matches(group: Capability, pattern: RegExp) {
    const hit = recent.match(pattern);
    if (hit) reasons.set(group, (followUp ? "近期消息" : "当前消息") + "匹配「" + hit[0] + "」");
    return !!hit;
  }
  if (Object.keys(req.mcp?.servers ?? {}).length || /安装|插件|扩展|帮我装|MCP/i.test(latest)) ids.add("extensions");
  // A selected skill must always reach the model. The catalog remains discoverable for open-ended work.
  if (req.aiSkills?.length || req.skillCatalog?.length || /技能|流程/.test(recent)) ids.add("skills");
  if (req.latestComputer || req.goalMode || fileMethodIds(recent, req.aiSkills).length || /电脑|本机|视频|成片|文件|脚本|环境/.test(recent)) ids.add("computer");
  if (req.wake || req.mentions?.some(m => m.kind === "account") || matches("account", /账号|人设|数据|发布|发了|粉丝|运营|作品|复盘|研究|创作者|后台|浏览器|播放量|观看量|曝光量/)) ids.add("account");
  if (req.wake || matches("memory", /记住|记下|记忆|偏好|喜欢|以后|人设|底线|人物背景|忘掉|忘记/)) ids.add("memory");
  if (req.wake || matches("writing", /文案|写|稿|笔记|发帖|发布|文章|文档|标题|选题/)) ids.add("writing");
  if (req.wake?.completed?.length || matches("research", /研究|同行|对标|竞品|运营|涨粉|获客|增长|策略|规划|经营|目标|复盘|养号|https:|网页/)) ids.add("research");
  const scheduling = !!req.sma?.repeating || matches("schedule", scheduleIntent) || matches("schedule", /计划|运营/) ||
    !!req.aiSkills?.some(k => k.id === "conversation.execution.automation");
  if (scheduling) ids.add("schedule");
  if (req.plan?.trim() || req.goalMode || req.wake || scheduling ||
      matches("plan", /先.+再|然后|并且|分别|批量|多平台|任务清单|待办清单|分步|逐项|\bto[ -]?do\b/im) ||
      matches("plan", /(?:^|\n)\s*1[.、）)]\s*\S[\s\S]*\n\s*2[.、）)]\s*\S/)) ids.add("plan");
  const currentTarget = phoneTarget(latest);
  if (req.sma?.app === xhsApp || currentTarget === xhsApp ||
      (currentTarget === undefined && matches("xhs", /小红书|运营空间|内容表现|xhs/i))) ids.add("xhs");
  const ongoing = req.latestTask && !["done", "failed", "stopped"].includes(req.latestTask.status);
  const resume = followUp && req.messages.slice(-4).some(m => m.calls?.some(c => /^(phone_|run_skill|run_sma)/.test(c.name)));
  const phoneSkill = req.aiSkills?.some(k => isAccountSkill(k.id) || k.id === "conversation.execution.phone-execution" || k.id === "conversation.execution.phone-operation");
  if (req.wake || ongoing || resume || phoneSkill || req.plan?.trim() || req.sma || req.mentions?.some(m => m.kind === "phone") ||
      phoneTarget(latest, req.phones?.flatMap(p => p.apps ?? [])) !== undefined ||
      matches("phone", /手机|屏幕|当前页面|app\b|打开|启动|接管|交还|发布|发给|发一|发到|私信|发送|下单|搜索|刷视频|养号|评论|点赞|关注|微信|淘宝|美团|采集|同步|流程|接着做|继续|停下|别发/i)) {
    ids.add("phone");
    if (!reasons.has("phone")) reasons.set("phone", req.wake ? "系统唤醒" : ongoing ? "在途任务" : resume ? "继续已有操作" : phoneSkill ? "指定技能" : req.plan?.trim() ? "工作单" : req.sma ? "手机脚本" : "匹配目标设备或应用");
  }
  if (ids.has("phone") || scheduling || ids.has("xhs")) ids.add("flow");
  if (ids.has("flow")) reasons.set("flow", "来自 " + ["phone", "schedule", "xhs"].filter(k => ids.has(k as Capability)).join(" / "));
  return ids;
}

/** One builder for both transports. Metadata comes from the same ordered parts as the rendered prompt.
 * Only missing static guidance goes through load_capabilities, never private per-turn advice. */
export function assemble(req: ChatRequest, mode: Mode, pi: boolean, catalog = "", preview = false) {
  const parts = base.map(part => ({ ...part }));
  const pending: (Part & { group: Capability })[] = [];
  const reasons = new Map<Capability,string>();
  const groups = mode === "full" ? matching(req, reasons) : new Set<Capability>();
  if (mode === "writing") groups.add("skills");
  const phone = groups.has("phone") || mode === "launch";
  function stage(item: Part, group: Capability, initial = groups.has(group)) {
    if (preview || initial) parts.push({ ...item, reason:reasons.get(group) });
    else pending.push({ ...item, group });
  }
  if (mode !== "full") parts.push({ id: "mode." + mode, text: focusedSystem(mode), source:"agent/prompts/modes.ts" });
  // Scoped metrics already have a fixed script. Other routes get the selection rule
  // with the matching capabilities, including late expansion on focused turns.
  if (preview || ((req.smaEnabled || req.sma) && !req.wake?.last && mode !== "metrics")) {
    stage({ id: "smaPriority", text: smaPriority, source: "agent/prompts/core.ts" },
      "flow", groups.has("flow") || mode === "launch");
  }
  // A final receipt can still inspect evidence, but has no dispatch tools.
  const closing = req.wake?.last && !preview;
  if (!closing) stage(part("account"), "account");
  stage(part("memory"), "memory");
  if (!closing) {
    stage(part("flow"), "flow");
    stage(part("phone"), "phone", phone);
    stage(part("xhs"), "xhs");
    stage(part("schedule"), "schedule");
    stage(part("plan"), "plan");
    stage(part("strategy"), "research");
  }
  if (req.wake || preview) parts.push(part("receipt"));
  stage(part("writing"), "writing", mode === "writing" || groups.has("writing"));
  if (mode === "full") parts.push(part("reply"));
  if (req.goalMode) parts.push({ id: "goalMode", text: goalMode });
  if (!closing && req.fullAccess) parts.push({ id: "fullAccess", text: fullAccess });
  if (!closing && req.phonePolicy && !req.aiSkills?.some(k => k.id === "conversation.execution.phone-execution")) {
    stage({ id: "conversation.execution.phone-execution", text: req.phonePolicy }, "phone", phone);
  }
  if (!preview && mode === "full") {
    parts.push({ id: "expand", text: expandNote });
  }
  parts.push(part(pi ? "pi" : "json"));
  if (catalog) stage({ id: "catalog", text: catalog }, "skills");
  for (const item of guidance(req)) {
    const group = item.id === "account-research" ? "research" : "skills";
    const fallback = item.id === "social-operations" && (mode === "full" || mode === "writing");
    stage(item, group, fallback || groups.has(group) || !!item.selected);
  }
  if (!preview && mode !== "writing" && mode !== "metrics") {
    const advice = xhsDataAdvice(req);
    if (process.env.LOOP_DEBUG_XHS === "1" && /[\\/]agent[\\/]src[\\/]main\.ts$/.test(Bun.main)) {
      console.error("[xhs-data]", JSON.stringify({mode, route:advice.route, reason:advice.reason, chars:advice.hint.length}));
    }
    if (advice.hint) parts.push({id:"xhs.data." + advice.route, text:advice.hint, reason:advice.reason, source:"agent/operations/xhs-data.ts"});
  }
  // Resolve only our identified templates. User skills can have the same ID.
  for (const item of [...parts, ...pending]) {
    if (!item.selected && item.id !== "catalog" && item.id !== "conversation.execution.phone-execution")
      item.text = livePrompt(item.id, item.text);
  }
  return {
    system: render(parts), parts, pending, groups,
    extra: () => render(pending),
  };
}

// Full reference snapshots for authoring and regression checks. Runtime calls assemble directly.
export function buildChatSystem(req: ChatRequest, pi = false) {
  return assemble(req, "full", pi, "", true).system;
}
const empty: ChatRequest = { messages: [], accounts: [], skills: [], context: "" };
export const CHAT_SYSTEM = buildChatSystem(empty);
export const CHAT_SYSTEM_PI = buildChatSystem(empty, true);
