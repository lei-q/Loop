import { contextInstructions } from "../../prompts/context";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_WEB_TOOLS } from "../../computer/codex/task";
import { motionGuideTool, motionTool } from "../../computer/codex/motion";
import { errandToolCatalog } from "../../phone/errand";
import { policies } from "./inventory";
import { keys, titles, xhsGuide, type PromptInfo } from "./domain";
import { modules } from "../../prompts/modules";
import { coordinationRules } from "../../prompts/coordination";
import { catalogHeader, expandNote, selectionNote } from "../../prompts/assemble";
import { chatToolDescriptions, hookNote, mcpNote } from "../../prompts/extensions";
import { errandMcpNote, errandLocalNote } from "../../prompts/phone-extensions";
import { skillActions, skillSystem, profileSync } from "../../prompts/phone-skill";
import { xhsPreamble } from "../../operations/xhs-data";
import { socialPrompts } from "../../operations/social-operations";
import { LOAD_HELP } from "../../planner/capabilities";
import { loopTools } from "../../skills/loop-tools";
import { webTools } from "../../research/web";
import { localNote, localTools, LOCAL_TOOL_NAMES, phoneAdbTool } from "../../computer/local";
import { labInstructions } from "./lab-instructions";
import { diagnosticInstruction } from "./diagnostic-codex";
import { skillInstruction } from "./skill-library";

// Only static product definitions and explicit placeholders. Never load a user's hooks or plugin settings.
const names: Record<string, string> = {
  identity: "身份与职责",
  "decision-making": "决策与收尾",
  access: "授权与资料边界",
  smaPriority: "全局执行规则 · SMA 优先与受阻处理",
  goalMode: "目标模式",
  fullAccess: "执行授权",
  account: "账号资料",
  memory: "记忆",
  flow: "流程选择",
  phone: "手机任务",
  receipt: "任务回执",
  xhs: "小红书操作",
  schedule: "定时任务",
  plan: "多步计划",
  strategy: "研究与策略",
  writing: "内容创作",
  reply: "回复规则",
  pi: "Pi 输出协议",
  json: "JSON 输出协议",
  "video-production": "视频制作",
  "editorial-work": "文稿诊断、改写与排版协作",
  "automation": "日程与长期委托", "file-work": "电脑文件与会话整理",
  "directional-browsing": "按方向浏览",
  "feedback-review": "反馈复盘",
  "skill-coordination": "技能协作",
  "account-research": "账号研究",
  "ongoing-operations": "持续经营",
  "xhs-copy-review": "小红书文案审核",
  "mode.answer": "简短问答",
  "mode.account": "账号查询",
  "mode.writing": "写作",
  "mode.metrics": "采集指标",
  "mode.launch": "打开应用",
  CODEX_DEVELOPER_INSTRUCTIONS: "Codex 任务",
  VIDEO_INSTRUCTIONS: "成片交付",
  MOTION_INSTRUCTIONS: "文字动效",
  SFX_INSTRUCTIONS: "视频动作音效",
  ERRAND_SYSTEM: "手机动作 · JSON",
  ERRAND_SYSTEM_PI: "手机动作 · Pi",
  ERRAND_VERIFY_SYSTEM: "终点验收",
  ERRAND_LESSONS_SYSTEM: "提炼经验",
  ERRAND_SKILL_SYSTEM: "技能提炼",
  ERRAND_PLAYBOOK_SYSTEM: "操作手册整理",
  ERRAND_PROGRESS_SYSTEM: "进度核验",
  EXPLORE_SYSTEM: "页面探索",
  LOCATE_SYSTEM: "定位控件",
  TRIAGE_SYSTEM: "异常分流",
  SCREEN_ONLY_NOTE: "仅屏幕",
  ERRAND_WEB_NOTE: "联网检索",
  STUCK_NOTE: "执行受阻",
  ERRAND_EXPLORE_NOTE: "探索补充",
  ALIASES_SYSTEM: "别名归并",
  DREAM_SYSTEM: "记忆整理",
  SUMMARY_SYSTEM: "话题摘要",
  reviewPolicy: "账号主动复盘",
  decisionReply: "用户答复分类",
  CAPTION_SYSTEM: "笔记标题与正文",
  REPLY_SYSTEM: "评论回复",
  businessTranscript: "商务资料转录",
  "business.reply": "商务回复",
  "business.managed": "商务托管回复",
  RESEARCH_SYSTEM_PROMPT: "进化研究",
  REFLECT_SYSTEM_PROMPT: "记忆反思",
  ATTRIBUTION_PROMPT: "失败归因",
  JUDGE_PROMPT: "任务验收",
  JUDGE_TEXT_NOTE: "纯文字验收",
  PAGE_RECOGNITION_PROMPT: "页面识别",
  SYSTEM_PROMPT: "执行决策",
  MERGE_SYSTEM_PROMPT: "技能合并",
};
export const promptCatalog: { id: string; body: string; prompt: PromptInfo }[] = [];
function add(
  id: string,
  body: string,
  stage: string,
  source: string,
  when: string,
  title = names[id.replace(/^engine\./, "")],
) {
  promptCatalog.push({ id, body: body.replaceAll("\r\n", "\n"), prompt: { stage, source, title: title || id, when } });
}
for (const [id, body] of Object.entries(policies)) {
  const file = (key: string) => "agent/prompts/" + key + ".ts";
  if (id.startsWith("engine."))
    add(id, body, "手机引擎", "engine/src/prompts.ts", "独立引擎按当前步骤选择，验收与规划分别请求模型。");
  else if (id in modules)
    add(
      id,
      body,
      "对话模块",
      file("modules"),
      id === "receipt"
        ? "任务唤醒时加入。"
        : id === "reply"
          ? "完整对话模式使用。"
          : id === "pi" || id === "json"
            ? "按模型协议选择。"
            : "按模式和任务匹配，或由 load_capabilities 补载。",
    );
  else if (id in coordinationRules)
    add(
      id,
      body,
      "技能协作",
      file("coordination"),
      "根据本轮委托、已选技能与历史调用匹配，见 agent/skills/skill-coordination.ts。",
    );
  else if (id.startsWith("mode."))
    add(id, body, "主对话", file("modes"), "由 agent/planner/chat-context.ts 选择 " + id.slice(5) + " 模式。");
  else if (id === "decision-making")
    add(id, body, "主对话", "shared/decision-making.ts", "主对话常驻，部分执行与判断模板也引用此规则。");
  else if (["identity", "goalMode", "fullAccess", "access", "smaPriority"].includes(id))
    add(
      id,
      body,
      "主对话",
      file("core"),
      id === "smaPriority" ? "启用脚本后随流程能力或手机启动加入。限定范围的指标采集沿用指定脚本。" : id === "goalMode"
        ? "本轮开启目标模式。"
        : id === "fullAccess"
          ? "话题已授权执行。"
          : "每轮由 agent/prompts/assemble.ts 加入。",
    );
  else if (id.endsWith("_INSTRUCTIONS"))
    add(id, body, "电脑执行", file("computer"), "交给 Codex 时按任务和视频要求组装。");
  else if (["DREAM_SYSTEM", "ALIASES_SYSTEM", "SUMMARY_SYSTEM"].includes(id))
    add(id, body, "记忆整理", file("reflection"), "后台整理时单独调用。");
  else if (id === "reviewPolicy" || id === "decisionReply")
    add(
      id,
      body,
      "运营与判断",
      file(id === "reviewPolicy" ? "review" : "decision"),
      id === "reviewPolicy" ? "复盘时另附输出结构与可用方法。" : "判断用户对待处理事项的回复。",
    );
  else if (id.startsWith("business") || ["CAPTION_SYSTEM", "REPLY_SYSTEM"].includes(id))
    add(id, body, "运营与判断", file("operations"), "由对应的商务、发布或评论任务调用。");
  else add(id, body, "手机执行", file("phone"), "手机任务按动作、环境或核验阶段选择。");
}
for (const [id, body, title, when] of [
  ["catalog", catalogHeader, "技能目录", "后接当轮可见的技能名称与描述。"],
  ["selection", selectionNote, "手选技能", "后接用户所选技能的正文。"],
  ["expand", expandNote, "补载能力", "完整对话模式可按需补载工具和说明。"],
])
  add(id, body, "技能协作", "agent/prompts/assemble.ts", when, title);
for (const route of keys)
  add(
    "xhs.data." + route,
    xhsPreamble + xhsGuide[route].hint,
    "运营与判断",
    "agent/operations/xhs-guidance.json",
    "由 agent/operations/xhs-data.ts 匹配并加上通用前缀。",
    "小红书 · " + titles[route],
  );
for (const [id, body] of Object.entries(socialPrompts))
  add(
    "social-operations." + id,
    body,
    "运营与判断",
    "agent/operations/social-operations.ts",
    "旧客户端缺少方法目录时按近期消息拼接。",
    "运营补充 · " + id,
  );
const ext = { tools: [{ name: "mcp__example" }], problems: [] };
for (const [id, body, title, file] of [
  ["mcp", mcpNote(ext), "外部工具", "agent/prompts/extensions.ts"],
  ["mcp.error", mcpNote({ tools: [], problems: ["{{连接问题}}"] }), "外部工具异常", "agent/prompts/extensions.ts"],
  ["local", localNote(["files_read"]), "本机工具", "agent/computer/local/index.ts"],
  ["hook", hookNote(["{{用户设置的内容}}"]), "用户事件补充", "agent/prompts/extensions.ts"],
  ["phone.mcp", errandMcpNote(ext), "手机外部工具", "agent/prompts/phone-extensions.ts"],
  [
    "phone.mcp.error",
    errandMcpNote({ tools: [], problems: ["{{连接问题}}"] }),
    "手机外部工具异常",
    "agent/prompts/phone-extensions.ts",
  ],
  ["phone.local", errandLocalNote(ext.tools), "手机只读工具", "agent/prompts/phone-extensions.ts"],
  [
    "phone.declared",
    errandLocalNote(ext.tools, ["{{声明工具}}"]),
    "手机技能声明工具",
    "agent/prompts/phone-extensions.ts",
  ],
])
  add(id, body, "扩展上下文", file, "按工具连接状态或用户设置追加，双花括号代表动态数据。", title);
for (const [id, body] of Object.entries({ base: skillSystem, ...skillActions, profile_sync: profileSync }))
  add(
    "phone.skill." + id,
    body,
    "手机执行",
    "agent/prompts/phone-skill.ts",
    "agent/phone/skill.ts 按通用规则、技能正文、动作要求的顺序拼接。",
    id === "base" ? "手机技能通用约束" : "动作要求 · " + id,
  );
function tool(name: string, description: unknown, file: string) {
  if (typeof description === "string" && description)
    add(
      "tool." + name,
      description,
      "工具说明",
      "agent/" + file + ".ts",
      "工具对模型可见时随定义提供，实际调用需核对执行结果。",
      name,
    );
}
for (const t of errandToolCatalog) tool("phone." + t.name, t.description, "phone/errand");
for (const [id, t] of Object.entries(loopTools({ steps: [], changes: [] })))
  tool(id, t.description, "skills/loop-tools");
for (const [id, t] of Object.entries(webTools(["web_search", "fetch_page"]))) tool(id, t.description, "research/web");
for (const [id, t] of Object.entries(chatToolDescriptions)) tool(id, t, "prompts/extensions");
tool("load_capabilities", LOAD_HELP, "planner/capabilities");
for (const t of [...localTools([...LOCAL_TOOL_NAMES], { read: () => [], addSkillDir: () => {} }), phoneAdbTool()])
  tool(
    t.name,
    t.description,
    "computer/local/" + (t.name === "adb_shell" ? "adb" : t.name === "shell" ? "shell" : "files"),
  );
for (const [id, body, title, file] of [
  ["intent", labInstructions.evaluator + labInstructions.intent, "复核用户意图", "lab-instructions"],
  ["audit", labInstructions.evaluator + labInstructions.audit, "复核执行过程", "lab-instructions"],
  ["diagnostic", diagnosticInstruction, "诊断分析", "diagnostic-codex"],
  ["skill", skillInstruction, "技能编辑", "skill-library"],
])
  add("console." + id, body, "调试台", "agent/eval/console/" + file + ".ts", "仅在调试台发起相应分析时使用。", title);

for (const t of CODEX_WEB_TOOLS) tool("codex." + t.name, t.description, "computer/codex/task");
for (const t of [motionGuideTool, motionTool]) tool("codex." + t.name, t.description, "computer/codex/motion");

// These Rust call sites pass an instruction inside a user message (sma_text).
// Only expose the named literal, never the whole file or the interpolated payload.
for (const [id, file, title] of [
  ["browser", "browser/planner", "浏览器只读规划"],
  ["translate", "creative/translate", "创意翻译"],
  ["sma", "sma/runner", "SMA 结构化返回"],
]) {
  const source = "src-tauri/src/" + file + ".rs";
  const path = join(import.meta.dir, "../../..", source);
  if (!existsSync(path)) continue;
  const raw = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  const literal = raw.match(/const LIVE_TEMPLATE: &str = r#"([\s\S]*?)"#;/)?.[1];
  if (literal)
    add(
      "host." + id,
      literal,
      "宿主任务",
      source,
      "通过 sma_text 随任务正文发送，双花括号代表动态值。",
      title,
    );
}

const contextNames: Record<string, string> = {
  computer: "最近电脑任务",
  phone: "最近手机任务",
  target: "沿用手机界面",
  sma: "SMA 路由",
  plan: "当前工作单",
  mentions: "点名范围",
};
for (const [id, body] of Object.entries(contextInstructions))
  add(
    "context." + id,
    body,
    "对话上下文",
    "agent/prompts/context.ts",
    "由 agent/planner/chat.ts 拼入本轮任务事实，按可用上下文选择。",
    contextNames[id],
  );
