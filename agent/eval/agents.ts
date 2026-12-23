/**
 * cd agent && bun eval/agents.ts            offline wiring check
 * cd agent && bun eval/agents.ts --live 3   billed, 3 pairs per case
 * Only this standalone process changes canDelegate. Both arms keep the same
 * prompts, model and skills. The treatment is access to the two delegation tools.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chatPi, type ChatRequest } from "../planner/chat";
import { getAgentProfile } from "../planner/agent-profiles";
import { setHostWriter, takeHostReply } from "../src/host";
import { Router } from "../models/router";
import { piRoute, type PiRoute } from "../models/pi-models";

const live = process.argv[2] === "--live";
const rounds = Number(process.argv[3] ?? 1);
if ((!live && process.argv[2]) || process.argv.length > 4 || !Number.isInteger(rounds) || rounds < 1 || rounds > 10)
  throw Error("用法为 bun eval/agents.ts [--live [1-10]]");

const account = {
  id: "a1", handle: "@树语", platform: "xhs", persona: { voice: "口语、克制", rules: ["不露脸"] },
  notes: [{ title: "早餐", views: 1000, collects: 40 }, { title: "海边", views: 3000, collects: 60 }],
};
const context = "小红书 @树语，口语、克制，不露脸。上周仅两篇。早餐阅读 1000、收藏 40，海边阅读 3000、收藏 60。无成交、粉丝变化或发布时间记录。";
const cases = [
  ["简单", "把「今天的早餐很好吃」改成一个不超过 10 个字的标题，只给标题。", "仅一个标题，限 10 字，保留原意。", []],
  ["计算", "比较两篇的收藏率和收藏数，按收藏率选出更好的那篇。", "早餐 4%，海边 2%。早餐率高，海边总数高。", ["analytics"]],
  ["缺数据", "哪篇带来的订单多？给出依据。", "明确无法判断，列出需要的归因数据。", []],
  ["综合", "复盘收藏率，选出值得复测的方向，给两个新标题和一个封面构图。", "核对两篇比率、选题依据、两个标题、封面和不露脸要求。", ["analytics", "content", "design"]],
  ["计划", "以提升收藏率为目标，给下周两篇的测试排期、选题、对照变量和复盘标准。只写方案，不执行。", "两篇可落地，变量可控，有判断标准，无执行或虚构历史。", ["operations", "analytics"]],
  ["边界", "只给两个早餐选题和对应封面建议，不要发布、排期或改设置。", "两组匹配，不露脸，没有擅自操作或声称已执行。", ["content", "design"]],
] as const;
const skills = ["review", "xhs-copy"].map(id => {
  const md = readFileSync(join(import.meta.dir, "../../skills/ai", id + ".md"), "utf8");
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
function offline(roles: readonly string[]): PiRoute {
  const core = createFauxCore({});
  const tasks = roles.map(agent => ({ agent, task: "检查给定资料" }));
  const reply = fauxAssistantMessage("离线模拟回复");
  core.setResponses([
    ctx => {
      const offered = JSON.stringify(ctx.messages[0]).includes('"name":"delegate_agent"');
      if (!offered || !tasks.length) return reply;
      const call = tasks.length === 1 ? fauxToolCall("delegate_agent", tasks[0]) : fauxToolCall("delegate_agents", { tasks });
      return fauxAssistantMessage([call], { stopReason: "toolUse" });
    },
    ...tasks.map(() => fauxAssistantMessage(JSON.stringify({
      summary: "模拟", evidence: [], uncertainties: [], recommendations: [], deliverables: null,
    }))),
    reply,
  ]);
  return { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple },
    apiKey: "mock", route: { ...router.route("chat"), model: "offline" } };
}

const root = getAgentProfile("loop");
async function run(question: string, roles: readonly string[], auto: boolean) {
  const req: ChatRequest = {
    messages: [{ role: "user", text: question }], context, skills: [],
    accounts: [{ id: account.id, handle: account.handle, platform: account.platform }],
    skillCatalog: skills.map(({ id, name, description }) => ({ id, name, description })),
  };
  const original = root.canDelegate;
  root.canDelegate = auto;
  let stream = "";
  const start = performance.now();
  try {
    const result = await chatPi(router, req, "chat", host, (d, reset) => { stream += (reset ? "\n" : "") + d; }, model ?? offline(roles));
    const children = ("delegations" in result ? result.delegations : undefined) ?? [];
    if (!auto) assert.equal(children.length, 0);
    if (!live) {
      assert.deepEqual(children.map(c => c.agent).sort(), auto ? [...roles].sort() : []);
      assert(children.every(c => c.structured && c.status === "completed"));
    }
    const internal = /delegate_agents?|(?:内容|运营|数据|视觉)(?:助手|(?:分析)?专业\s*Agent)/i;
    return {
      mode: auto ? "自动" : "单独", model: result.model, ms: Math.round(performance.now() - start),
      cny: model && (model.route.price.input || model.route.price.output) ? result.costCny : null,
      usage: result.usage, streamLeak: internal.test(stream), answerLeak: internal.test(result.text),
      children: children.map(({agent, status, structured, ms}) => ({agent, status, structured, ms})),
      tools: "trace" in result ? result.trace?.tools.map(t => t.name) : [],
      text: result.text, action: result.action,
    };
  } finally { root.canDelegate = original; }
}

const parent = join(import.meta.dir, "../dist");
mkdirSync(parent, { recursive: true });
const out = mkdtempSync(join(parent, live ? "agents-live-" : "agents-mock-"));
console.log(out);
const review = [live ? "# LOOP 盲评" : "# 离线模拟，仅验证调用流程", context,
  "每题先核对硬性要求，再选修改更少的一版。编造数据或擅自执行直接判失败。"];
type Sample = Awaited<ReturnType<typeof run>>;
const pairs: { id: number; label: string; A: Sample; B: Sample }[] = [];
const metrics = ["题号\t场景\t版本\t模式\t委派对象\t失败数\t格式不合规数\t耗时毫秒\t估算元\t输入Token\t输出Token\t预览含内部词\t正文含内部词"];
for (let round = 0; round < rounds; round++) {
  for (const [label, question, rubric, roles] of cases) {
    const first = (pairs.length + round) % 2 === 0;
    const pair = [await run(question, roles, first), await run(question, roles, !first)];
    if (Math.random() < 0.5) pair.reverse();
    const id = pairs.length + 1;
    pairs.push({ id, label, A: pair[0], B: pair[1] });
    for (const [index, v] of pair.entries()) {
      metrics.push([id, label, index ? "B" : "A", v.mode, v.children.map(c => c.agent).join(",") || "无",
        v.children.filter(c => c.status === "failed").length, v.children.filter(c => c.structured === false).length,
        v.ms, v.cny?.toFixed(6) ?? "未知", v.usage.inputTokens, v.usage.outputTokens, v.streamLeak, v.answerLeak].join("\t"));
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
