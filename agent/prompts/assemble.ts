import { decisionMaking } from "../../shared/decision-making";
import { inlineGuidance } from "../operations/social-operations";
import { xhsDataAdvice } from "../operations/xhs-data";
import type { ChatRequest } from "../planner/chat";
import type { Mode } from "../planner/chat-context";
import { focusedSystem } from "./modes";
import { coordinationRules } from "./coordination";
import { skillCoordination } from "../skills/skill-coordination";
import { access, fullAccess, goalMode, identity } from "./core";
import { modules } from "./modules";

export const promptInventory = {
  identity, "decision-making": decisionMaking, access, goalMode, fullAccess, ...modules, ...coordinationRules,
};
type Module = keyof typeof modules;
type Part = { id: string; text: string; selected?: boolean };
const base: Part[] = [
  { id: "identity", text: identity },
  { id: "decision-making", text: decisionMaking },
  { id: "access", text: access },
];
const part = (id: Module): Part => ({ id, text: modules[id] });
const render = (parts: Part[]) => parts.map(p => p.text).join("\n\n");
const full: Module[] = ["account", "memory", "flow", "phone", "receipt", "xhs", "schedule", "plan", "strategy", "writing", "reply"];

export function skillCatalogText(cat: NonNullable<ChatRequest["skillCatalog"]>): string {
  if (!cat.length) return "";
  return `# 对话技能
根据需要用 use_skill 读取相关方法，参考文件用 skill_file 按需取用。研究同行、对标账号时选同行研究。诊断先检查本号数据，外部对照能改变判断时再研究同行。
${cat.map(k => `- ${k.id}「${k.name}」：${k.description || "（没有描述）"}`).join("\n")}`;
}

function guidance(req: ChatRequest): Part[] {
  const picked = req.aiSkills ?? [];
  const parts: Part[] = [
    { id: "social-operations", text: inlineGuidance(req) },
    ...skillCoordination(req),
  ];
  if (picked.length) {
    parts.push({ id: "selection", text: "用户选择了以下技能。按当前阶段选用，回答格式和授权范围不变。" });
    for (const k of picked) parts.push({ id: k.id, text: `## ${k.name}\n${k.instructions.trim()}`, selected: true });
  }
  return parts.filter(p => p.text);
}

function matching(req: ChatRequest): Set<Module> {
  const recent = req.messages.filter(m => m.role === "user" && !m.text.startsWith("（系统通知"))
    .slice(-3).map(m => m.text.split(/【关联资料|\n（附件：/u)[0]).join("\n");
  const ids = new Set<Module>(["account", "memory", "reply", "writing"]);
  const scheduling = /定时|每天|每周|每月|每隔|每.{0,5}(小时|分钟|天|周)|周期|日常|安排|排期|重复|停掉|停用|暂停|恢复|取消|计划|长期|持续|运营/.test(recent);
  if (scheduling) ids.add("schedule");
  if (req.plan?.trim() || req.goalMode || req.wake || scheduling || /先.+再|然后|并且|分别|批量|多平台/.test(recent)) ids.add("plan");
  if (/运营|涨粉|获客|增长|策略|规划|经营|目标|复盘/.test(recent)) ids.add("strategy");
  if (/小红书|养号|运营空间|内容表现|xhs/i.test(recent) || req.sma?.app === "com.xingin.xhs") ids.add("xhs");
  if (req.wake) ids.add("receipt");
  if (req.wake || req.latestTask && !["done","failed","stopped"].includes(req.latestTask.status) || req.plan?.trim() || req.sma || req.mentions?.some(m => m.kind === "phone") ||
      req.aiSkills?.some(k => k.id === "phone-execution" || k.id === "execution.phone-operation") ||
      req.messages.slice(-4).some(m => m.calls?.some(c => /^(phone_|run_skill|run_sma)/.test(c.name))) ||
      /手机|屏幕|当前页面|app\b|打开|启动|接管|交还|发布|发给|发一|发到|私信|发送|下单|搜索|搜索框|刷视频|养号|评论|点赞|关注|微信|抖音|小红书|快手|淘宝|美团|采集|同步|流程|接着做|继续|停下|别发/i.test(recent)) ids.add("phone");
  if (ids.has("phone") || scheduling) ids.add("flow");
  return ids;
}

/** One builder for both transports. Metadata comes from the same ordered parts as the rendered prompt.
 * Only missing static guidance goes through load_capabilities, never private per-turn advice. */
export function assemble(req: ChatRequest, mode: Mode, pi: boolean, catalog = "", preview = false) {
  const parts = [...base];
  const pending: Part[] = [];
  const wanted = preview ? new Set(full) : matching(req);
  if (mode !== "full") parts.push({ id: "mode." + mode, text: focusedSystem(mode) });
  for (const id of full) {
    const initial = mode === "full" ? wanted.has(id) : mode === "writing" && id === "writing";
    (initial ? parts : pending).push(part(id));
  }
  if (req.goalMode) parts.push({ id: "goalMode", text: goalMode });
  if (req.fullAccess) parts.push({ id: "fullAccess", text: fullAccess });
  const phone = mode === "full" && wanted.has("phone");
  if (req.phonePolicy && !req.aiSkills?.some(k => k.id === "phone-execution")) {
    (phone ? parts : pending).push({ id: "phone-execution", text: req.phonePolicy });
  }
  const canExpand = pending.length > 0;
  if (canExpand && mode === "full") parts.push({id:"expand", text:
    "需要未加载的手机操作、排期、规划或运营说明时，用 load_capabilities 补齐。补载不会扩大授权。"});
  parts.push(part(pi ? "pi" : "json"));
  const withSkills = mode === "full" || mode === "writing";
  const target = withSkills ? parts : pending;
  if (catalog) target.push({ id: "catalog", text: catalog });
  target.push(...guidance(req));
  if (!preview && mode !== "writing" && mode !== "metrics") {
    const advice = xhsDataAdvice(req);
    if (process.env.LOOP_DEBUG_XHS === "1" && /[\\/]agent[\\/]src[\\/]main\.ts$/.test(Bun.main)) {
      console.error("[xhs-data]", JSON.stringify({mode, route:advice.route, reason:advice.reason, chars:advice.hint.length}));
    }
    if (advice.hint) parts.push({id:"xhs.data." + advice.route, text:advice.hint});
  }
  return {
    system: render(parts), canExpand, parts, pending, withSkills, phone,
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
