import { contextMode } from "../planner/chat-context";
import { initialMethod, supportsSkill } from "../skills/task-methods";
import { videoRequest } from "../computer/capabilities";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assemble, skillCatalogText } from "../prompts/assemble";
import { capabilityLoader } from "../planner/capabilities";
import type { ChatRequest } from "../planner/chat";
import { phoneSkillSystem } from "../phone/skill";
import { ERRAND_EXPLORE_NOTE, EXPLORE_SYSTEM, ERRAND_SYSTEM, ERRAND_SYSTEM_PI, ERRAND_PROGRESS_SYSTEM, ERRAND_VERIFY_SYSTEM } from "../prompts/phone";
import { decisionMaking, evidenceRules } from "../../shared/decision-making";

function skill(path: string) {
  const file = readFileSync(new URL("../../skills/" + path + "/SKILL.md", import.meta.url), "utf8");
  const [, head, instructions] = file.split(/^---\s*$/m);
  return {
    id: path.replace("conversation/", "conversation.").replace(/^phone\//, "").replaceAll("/", "."),
    name: head.match(/^name: (.+)$/m)![1],
    description: head.match(/^description: (.+)$/m)![1],
    instructions: instructions.trim(),
    tools: [],
  };
}
const phonePolicy = skill("conversation/execution/phone-execution").instructions;
const browse = skill("conversation/operations/directional-browsing");
const learn = skill("conversation/learning/skill-improvement");
const catalog = [browse, learn].map(({ id, name, description }) => ({ id, name, description }));
function request(text: string): ChatRequest {
  return { messages: [{ role: "user", text }], context: "", accounts: [], skills: [],
    phonePolicy, skillCatalog: catalog, smaEnabled: true };
}

for (const pi of [true, false]) {
  test("即时和日常共享任务与选路规则，按需加载运营方法 " + pi, () => {
    for (const when of ["立即", "每天"]) {
      const req = request(when + "在小红书养号，方向是 AI 工具");
      const { parts, system } = assemble(req, "full", pi, skillCatalogText(catalog));
      const ids = parts.map(p => p.id);
      expect(system.split(decisionMaking)).toHaveLength(2);
      expect(system.split(phonePolicy)).toHaveLength(2);
      expect(ids.filter(id => id === "smaPriority")).toHaveLength(1);
      expect(ids.includes("schedule")).toBe(when === "每天");
      expect(ids).toContain("directional-browsing");
      expect(ids).not.toContain("xhs-copy-review");
      expect(system).toContain("优先调参");
      expect(system).toContain("不阻断当前任务或定时执行");
      expect(system).not.toMatch(/xhs\.warmup|至少\s*10\s*篇/);
    }
    expect(browse.instructions).toContain("自主选择");
    expect(browse.instructions).toContain("列表曝光不能当成已读");
  });

  test("拒绝养号、独立浏览、关闭脚本和最后回执不加载错误操作说明 " + pi, () => {
    for (const text of ["不要养号，在小红书浏览笔记", "打开微信", "读取小红书笔记"]) {
      const p = assemble({ ...request(text), smaEnabled: false }, "full", pi);
      expect(p.parts.map(x => x.id)).not.toContain("directional-browsing");
      expect(p.system).not.toMatch(/run_sma|sma_search|首次确认这篇成稿/);
    }
    const last = assemble({ ...request("每天浏览笔记"), wake: { last: true, depth: 3 } }, "full", pi);
    expect(last.system).toContain("最后一轮不再派单");
    // Reading a previous receipt is allowed, starting another task is not.
    expect(last.system).toContain("phone_task_result");
    expect(last.system + last.extra()).not.toMatch(/run_skill|run_sma|phone_task(?!_result\b)|publish_post/);
    expect(last.system).not.toContain(phonePolicy);
  });
}

test("日程补充时间后保留以账号为范围的执行方式", () => {
  const req = request("长期养号，方向是 AI 工具，每次三分钟");
  req.skillCatalog = [...catalog, ...methods];
  req.messages.push({ role: "loop", text: "每天几点开始？" }, { role: "user", text: "21:00" });
  req.sma = { id:"xhs/base/xhs_keyword_nurturing", app:"com.xingin.xhs", title:"关键词浏览",
    repeating:true, ready:true, needs:["search_keywords","run_seconds"], gates:[], runSeconds:180 };
  const out = assemble(req, contextMode(req), true);
  expect(out.groups.has("schedule")).toBe(true);
  for (const id of ["automation","directional-browsing","schedule"]) expect(out.parts.some(p => p.id === id)).toBe(true);
});

test("上一轮写稿不应让养号或数据读取进入合规选稿，停用的方法不再推荐", () => {
  const r = request("写小红书笔记");
  r.messages.push({ role: "loop", text: "初稿" }, { role: "user", text: "继续在抖音养号" });
  const next = assemble({ ...r, skillCatalog: [] }, "full", true);
  expect(next.system).not.toContain("首次确认这篇成稿");
  expect(next.system).not.toContain(browse.id);
  expect(next.groups.has("xhs")).toBe(false);
  const receipt = assemble({
    ...request("帮我制作视频"), wake: { last: true, depth: 3 },
    skillCatalog: [{ id: "conversation.execution.video-production", name: "视频", description: "制作成片" }],
  }, "full", true);
  expect(receipt.system).not.toContain("computer_task");
});

test("后加载的手机和日程能力只补一次脚本规则，并遵循实际可用工具", () => {
  for (const group of ["phone", "schedule"] as const) {
    const policy = assemble(request("什么意思"), "answer", false);
    const loader = capabilityLoader(policy, [], ["run_sma", "sma_describe", "phone_task"], () => "目录");
    const first = loader.load({ groups: [group] });
    expect(first.added).toContain("run_sma");
    expect(first.parts.map(x => x.id)).toContain("smaPriority");
    expect(loader.load({ groups: ["flow"] }).parts).toEqual([]);
    const disabled = capabilityLoader(policy, [], ["phone_task"], () => "");
    expect(disabled.load({ groups: [group] }).added).not.toContain("run_sma");
  }
});

test("真实手机流程只携带操作协议和平台知识，不含主对话派单指令", () => {
  for (const path of ["phone/xhs/read_stats", ...["xhs", "douyin", "bilibili", "weibo", "kuaishou"].map(p => "phone/" + p + "/profile_sync")]) {
    const { id, instructions } = skill(path);
    const system = phoneSkillSystem({ skill: id, instructions });
    expect(system.split(instructions)).toHaveLength(2);
    expect(system).toContain("整数编号");
    expect(system).toContain(id.endsWith("read_stats") ? "progress.posts" : "avatar_bounds");
    expect(system).not.toMatch(/run_skill|run_sma|assign|phone_task|get_account/);
  }
  expect(() => phoneSkillSystem({skill: "xhs.warmup", instructions: ""})).toThrow("未知手机技能");
});

test("执行、进度和验收共享证据规则，避免自定数量和重复计数", () => {
  for (const s of [ERRAND_SYSTEM, ERRAND_SYSTEM_PI]) {
    expect(s.split(decisionMaking)).toHaveLength(2);
    expect(s).toContain("按对象去重");
  }
  for (const s of [ERRAND_VERIFY_SYSTEM, ERRAND_PROGRESS_SYSTEM]) expect(s).toContain(evidenceRules);
});

test("新方法可只读试用，替换前向用户说明依据和影响", () => {
  for (const system of [ERRAND_EXPLORE_NOTE, EXPLORE_SYSTEM]) {
    expect(system).toContain("只读");
    expect(system).toMatch(/不得[^。]*加入购物车/);
  }
  const req = request("这个新流程可以推广吗");
  const p = assemble(req, "full", true);
  expect(p.system).toContain("核心步骤和判断逻辑");
  expect(p.system).toContain("等待明确确认");
  const selected = assemble({ ...req, aiSkills: [learn], skillCatalog: [] }, "full", false);
  expect(selected.system.split(learn.instructions)).toHaveLength(2);
  for (const rule of ["离线回放", "小范围只读试用", "失败案例", "恢复原版", "未明确确认前沿用原流程"]) {
    expect(selected.system).toContain(rule);
  }
});

const methods = ["conversation/general/web-search", "conversation/general/prompt-clarifier",
  ...["docx", "pdf", "pptx", "xlsx", "session-cleaner", "automation"].map(k => "conversation/execution/" + k)].map(skill);

test("新方法可按需读取，普通聊天不展开全部正文", () => {
  expect(methods.every(supportsSkill)).toBe(true);
  const req = { ...request("普通问答"), skillCatalog: methods };
  const { system } = assemble(req, "full", false, skillCatalogText(methods));
  for (const method of methods) expect(system).not.toContain(method.instructions);
  expect(system).not.toContain("computer_task");
  expect(videoRequest("制作带动画的 PPTX")).toBe(false);
  expect(videoRequest("把 PPT 导出成 MP4 视频")).toBe(true);
});

for (const pi of [true, false]) {
  test("文件需求到电脑任务，写正文不启动文件处理 " + pi, () => {
    for (const text of ["写一份 Word 方案", "检查报价.xlsx", "制作带动效的 PPT", "整理导出的聊天记录", "总结这个 PDF"]) {
      const req = { ...request(text), skillCatalog: methods };
      const out = assemble(req, contextMode(req), pi);
      expect(out.groups.has("computer")).toBe(true);
      expect(out.parts.map(k => k.id)).toContain("file-work");
    }
    const simple = request("写一篇 WordPress 介绍");
    expect(contextMode(simple)).toBe("writing");
    expect(assemble(simple, "full", pi).system).not.toContain("computer_task");
  });
  test("长期养号识别日程，单次、停用和最后回执不加载日程方法 " + pi, () => {
    for (const text of ["长期养号", "每晚养号", "暂停日程", "立即养号"]) {
      const req = { ...request(text), skillCatalog: methods };
      const out = assemble(req, contextMode(req), pi);
      expect(out.parts.some(p => p.id === "automation")).toBe(text !== "立即养号");
      expect(out.groups.has("schedule")).toBe(text !== "立即养号");
      expect(assemble(request(text), "full", pi).parts.some(p => p.id === "automation")).toBe(false);
      expect(assemble({ ...req, wake: { last: true, depth: 3 } }, "full", pi).system).not.toContain("conversation.execution.automation");
    }
  });
}

test("原始澄清案例与文件任务匹配相应方法，交叉任务按需选择", () => {
  for (const text of [
    "帮我把这个项目的性能搞好一点。",
    "帮我研究一下这个技术方案哪个更好。",
    "帮我把这段话改成一个高质量提示词，让 Agent 能真正按我的要求做事。",
    "优化这段提示词，要求按仓库汇总 XLSX，别真的执行",
  ]) expect(initialMethod(text)).toBe("conversation.general.prompt-clarifier");
  for (const [text, id] of [
    ["检查合同.docx 的修订", "conversation.execution.docx"],
    ["填写这个 PDF 表单", "conversation.execution.pdf"],
    ["请用模板制作 PPT", "conversation.execution.pptx"],
    ["核对报价表.xlsx 总计", "conversation.execution.xlsx"],
    ["整理会话里的流式快照", "conversation.execution.session-cleaner"],
  ]) expect(initialMethod(text)).toBe(id);
  for (const text of ["你好", "PDF 是什么", "帮我把 PDF 转成 Word", "介绍一下 WordPress"]) {
    expect(initialMethod(text)).toBeUndefined();
  }
});

const editorialMethods = ["conversation/general/speak-human", "conversation/operations/resonance-review",
  "conversation/operations/title-cover-intro", "conversation/execution/wechat-html"].map(skill);
test("文字任务先读对应技能，阶段与附件分开，避开无关的成片与发布", () => {
  expect(editorialMethods.every(supportsSkill)).toBe(true);
  for (const [text, id] of [
    ["太像客服腔，帮我改成给朋友发的语气", "conversation.general.speak-human"],
    ["把这句改一下，太 AI 了", "conversation.general.speak-human"],
    ["这篇稿子只改个开头", "conversation.operations.title-cover-intro"],
    ["帮我写条微信，只给我能复制的文字", "conversation.general.speak-human"],
    ["诊断这份文稿为何没有共鸣，再改标题和封面", "conversation.operations.resonance-review"],
    ["只用已经拍好的原话，帮我选冷开场", "conversation.operations.title-cover-intro"],
    ["只改标题，不要诊断文案共鸣", "conversation.operations.title-cover-intro"],
    ["生成视频号的封面文字", "conversation.operations.title-cover-intro"],
    ["我只要一段给客户发的微信文字", "conversation.general.speak-human"],
    ["做一下短视频开头的口播，不能补拍", "conversation.operations.title-cover-intro"],
    ["把 Markdown 转成公众号 HTML，按六版预览", "conversation.execution.wechat-html"],
    ["帮我把这篇公众号文章排版，保持原稿", "conversation.execution.wechat-html"],
  ]) {
    expect(initialMethod(text)).toBe(id);
    const req = { ...request(text),skillCatalog:editorialMethods };
    const out = assemble(req,contextMode(req),true);
    expect(out.parts.map(p=>p.id)).toContain("editorial-work");
    if (id === "conversation.execution.wechat-html") expect(out.groups.has("computer")).toBe(true);
    expect(videoRequest(text)).toBe(false);
    expect(assemble({...req,skillCatalog:[]},"full",true).parts.map(p=>p.id)).not.toContain("editorial-work");
  }
  for (const text of ["公众号今天阅读量多少", "复盘这篇已发布文章的播放量与共鸣", "什么是共鸣",
    "看看【关联资料】帮我写条微信", "不要做封面文字", "帮我打开微信", "介绍一下标题栏"]) {
    expect(initialMethod(text)).toBeUndefined();
  }
  expect(videoRequest("制作视频开头动画，输出 MP4")).toBe(true);
});

test("已加载的公众号排版可继续用电脑任务，排版说明没有引入不存在的本地依赖", () => {
  const html = editorialMethods.find(s=>s.id==="conversation.execution.wechat-html")!;
  const req = {...request("就用第一个"),aiSkills:[html]};
  const out = assemble(req,contextMode(req),false);
  expect(out.groups.has("computer")).toBe(true);
  expect(out.parts.filter(p=>p.id===html.id)).toHaveLength(1);
  expect(out.system).not.toContain("templates/styles.md");
});
