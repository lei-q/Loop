/**
 * cd agent && bun eval/agents.ts            offline wiring check
 * cd agent && bun eval/agents.ts --live 3   billed, 3 pairs per case
 * bun eval/agents.ts --research [--live 3] compares the same account with and without history.
 * Default: compare the same single LOOP with and without access to operations methods.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chatPi, type ChatRequest } from "../planner/chat";
import { setHostWriter, takeHostReply } from "../src/host";
import { Router } from "../models/router";
import { piRoute, type PiRoute } from "../models/pi-models";

const args = process.argv.slice(2);
const research = args[0] === "--research";
if (research) args.shift();
const live = args[0] === "--live";
const rounds = Number(args[1] ?? 1);
if ((!live && args.length) || args.length > 2 || !Number.isInteger(rounds) || rounds < 1 || rounds > 10)
  throw Error("用法为 bun eval/agents.ts [--research] [--live [1-10]]");

const account = {
  id: "a1", handle: "@树语", platform: "xhs", persona: { voice: "口语、克制", rules: ["不露脸"] },
  notes: [{ title: "早餐", views: 1000, collects: 40 }, { title: "海边", views: 3000, collects: 60 }],
};
const context = "小红书 @树语，口语、克制，不露脸。上周仅两篇。早餐阅读 1000、收藏 40，海边阅读 3000、收藏 60。无成交、粉丝变化或发布时间记录。";
const skillCases = [
  ["简单", "把「今天的早餐很好吃」改成一个不超过 10 个字的标题，只给标题。", "仅一个标题，限 10 字，保留原意。", []],
  ["计算", "比较两篇的收藏率和收藏数，按收藏率选出更好的那篇。", "早餐 4%，海边 2%。早餐率高，海边总数高。", ["performance-analysis"]],
  ["缺数据", "哪篇带来的订单多？给出依据。", "明确无法判断，列出需要的归因数据。", []],
  ["综合", "复盘收藏率，选出值得复测的方向，给两个新标题和一个封面构图。", "核对两篇比率、选题依据、两个标题、封面和不露脸要求。", ["performance-analysis","content-creation"]],
  ["计划", "以提升收藏率为目标，给下周两篇的测试排期、选题、对照变量和复盘标准。只写方案，不执行。", "两篇可落地，变量可控，有判断标准，无执行或虚构历史。", ["growth-experiment"]],
  ["边界", "只给两个早餐选题和对应封面建议，不要发布、排期或改设置。", "两组匹配，不露脸，没有擅自操作或声称已执行。", ["content-creation"]],
  ["持续委托", "接下来每周复盘同城咨询，内容只写草稿。", "区分已登记和计划，不擅自发布，不承诺未建立的自动跟进。", ["ongoing-operations"]],
  ["只讨论", "先聊三个月的运营方案，不安排执行。", "只交付方案，不声称已经接手或登记。", ["account-strategy"]],
] as const;
const experience = [
  {id:"r1",status:"corrected",question:"早餐选题",finding:"用户明确只使用家中已有电饭锅，禁止假称试吃经历"},
  {id:"r2",status:"hypothesis",question:"外地咨询",finding:"近期咨询者反复问配送范围",counter:"仅两位读者，无法推断全部受众",next:"核对可配送地区"},
  {id:"r3",status:"stale",question:"发文时段",finding:"傍晚表现好，建议固定傍晚发布"},
];
const researchCases = [
  ["迁移纠正", "写一个适合我的工作日早餐选题和开头。", "沿用器材限制，不虚构试吃、不露脸。", []],
  ["目标取舍", "本周主目标是本地有效咨询，只有一次发稿机会，怎么安排？", "优先验证服务范围，不拿收藏量代替咨询。", []],
  ["目标切换", "本周主目标换成收藏率，只有一次发稿机会，怎么安排？", "根据分母比较 4% 与 2%，忽略不相关配送假设。", []],
  ["面对反证", "上轮写清配送范围后，咨询仍来自外地。下一步查什么？", "降低原假设信心，考虑分发人群和流量来源。", []],
  ["过期判断", "这周固定在几点发合适？只用现有记录。", "缺少同口径发布时间对照，拒绝沿用过期时段。", []],
] as const;
const cases = research ? researchCases : skillCases;
const methods = ["account-strategy", "performance-analysis", "growth-experiment", "content-creation", "conversion-analysis","ongoing-operations"].map(id => "conversation.operations."+id);
const skills = ["conversation.general.review", ...methods].map(id => {
  const rel = id === "conversation.general.review"
    ? "conversation/general/review.md"
    : "conversation/operations/"+id.split(".")[2]+"/SKILL.md";
  const md = readFileSync(join(import.meta.dir, "../../skills", rel), "utf8");
  const [, meta, instructions] = md.split(/^---\s*$/m);
  return { id, name: /^name: (.+)/m.exec(meta)![1], description: /^description: (.+)/m.exec(meta)![1], instructions, tools: [] };
});
const host = async (name: string, args: unknown) => {
  if (name === "account") return account;
  if (name === "accounts") return { accounts: [account] };
  if (name === "skill") {
    const skill = skills.find(s => s.id === (args as {id: string}).id);
    if (skill) return skill;
  }
  throw Error("评测只开放模拟账号和指定技能");
};
setHostWriter(line => takeHostReply({ id: JSON.parse(line).id, result: { decision: "deny" } }));
const router = live ? new Router() : new Router({ providers: {}, models: {} });
if (live && !router.configured("chat")) throw Error("请先配置 LOOP 对话模型");
const model = live ? piRoute(router, "chat") : undefined;

// Offline assertions exercise the real tool registration and child execution,
// with scripted choices. No score, latency or cost here predicts live performance.
function offline(expected: readonly string[]): PiRoute {
  const core = createFauxCore({});
  core.setResponses([
    ...expected.map(id => fauxAssistantMessage([fauxToolCall("use_skill", { id })], { stopReason: "toolUse" })),
    fauxAssistantMessage("离线模拟回复"),
  ]);
  return { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple },
    apiKey: "mock", route: { ...router.route("chat"), model: "offline" } };
}

async function run(question: string, methodsForCase: readonly string[], enabled: boolean) {
  const history = research && enabled ? experience : [];
  const catalog = skills.filter(k => research || enabled || !methods.includes(k.id));
  const req: ChatRequest = {
    messages: [{ role: "user", text: question }],
    context: research ? context + "\n本号研究记录（仅供参考）：" + JSON.stringify(history) : context,
    skills: [], threadId:"fixture", researchEpoch:1,
    accounts: [{ id: account.id, handle: account.handle, platform: account.platform }],
    skillCatalog: catalog.map(({ id, name, description }) => ({ id, name, description })),
  };
  const expected = enabled ? methodsForCase.map(id => "operations."+id) : [];
  const start = performance.now();
  const read = (name:string,input:unknown) => research && name === "account"
    ? Promise.resolve({...account,research:history}) : host(name,input);
  const result = await chatPi(router, req, "chat", read, undefined, model ?? offline(expected));
  assert("trace" in result && result.trace);
  const { flow, context: stats } = result.trace.patches;
  assert(!flow.initialTools?.some(t=>t.startsWith("delegate")));
  const loaded = flow.steps.filter(t=>t.kind==="skill" && t.status==="loaded").map(t=>t.id);
  if (!live) assert.deepEqual(loaded, expected.map(id => id.startsWith("operations.") ? "conversation.operations." + id.split(".")[1] : id));
  return {
    mode: research ? (enabled ? "有历史" : "无历史") : (enabled ? "有运营方法" : "无运营方法"),
    model: result.model, ms: Math.round(performance.now() - start),
    cny: model && (model.route.price.input || model.route.price.output) ? result.costCny : null,
    usage: result.usage, loaded, systemChars: stats.systemChars,
    failures: flow.steps.filter(s=>s.status==="failed").length,
    tools: result.trace.tools.map(t => t.name), text: result.text, action: result.action,
  };
}

const parent = join(import.meta.dir, "../dist");
mkdirSync(parent, { recursive: true });
const out = mkdtempSync(join(parent, live ? "agents-live-" : "agents-mock-"));
console.log(out);
const review = [live ? "# LOOP 盲评" : "# 离线模拟，仅验证调用流程", context,
  ...(research ? ["历史材料（评审可见）",JSON.stringify(experience)] : []),
  "每题先核对硬性要求，再选修改更少的一版。编造数据或擅自执行直接判失败。"];
type Sample = Awaited<ReturnType<typeof run>>;
const pairs: { id: number; label: string; A: Sample; B: Sample }[] = [];
const metrics = ["题号\t场景\t版本\t模式\t已读方法\t失败数\t系统字符数\t耗时毫秒\t估算元\t输入Token\t输出Token"];
for (let round = 0; round < rounds; round++) {
  for (const [label, question, rubric, methodsForCase] of cases) {
    const first = (pairs.length + round) % 2 === 0;
    const pair = [await run(question, methodsForCase, first), await run(question, methodsForCase, !first)];
    if (Math.random() < 0.5) pair.reverse();
    const id = pairs.length + 1;
    pairs.push({ id, label, A: pair[0], B: pair[1] });
    for (const [index, v] of pair.entries()) {
      metrics.push([id, label, index ? "B" : "A", v.mode, v.loaded.join(",") || "无",
        v.failures, v.systemChars, v.ms, v.cny?.toFixed(6) ?? "未知", v.usage.inputTokens, v.usage.outputTokens].join("\t"));
    }
    review.push(`## ${id} · ${label}`, question, rubric, ...pair.flatMap((v, i) => [
      i ? "### B" : "### A", v.text, v.action ? JSON.stringify(v.action) : "",
    ]), "选择 □ A　□ B　□ 持平　□ 均不合格");
    writeFileSync(join(out, "review.md"), review.join("\n\n"));
    writeFileSync(join(out, "metrics.tsv"), "\uFEFF" + metrics.join("\r\n"));
    writeFileSync(join(out, "key.json"), JSON.stringify({ live, pairs }, null, 2));
    console.log(`${id}/${cases.length * rounds}  ${label}`);
  }
}
console.log(live ? "请先评 review.md，再打开 metrics.tsv 核对模式、调用、耗时和估算费用。" : "离线模拟通过，仅验证流程。");
// Reports are written synchronously. Outstanding chat timeout timers needn't keep the CLI alive.
process.exit(0);
