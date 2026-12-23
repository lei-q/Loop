/**
 * Does the 对话 plan when the user gives a goal (REQ-197)? Runs the real chat model from
 * ~/.loop/settings.json:  cd agent && bun eval/plan.ts [次数，默认 2]
 * 只跑名字里带某段字的用例，并看回复原文：CASE=运营小红书 SHOW=1 bun eval/plan.ts 2
 *
 * Loop's own data comes from a fixed fake host (one account, one phone), so every run plans from
 * the same facts. Each case says what the answer must (and must not) do; each runs several times
 * because a model that plans only some of the time is not planning.
 */
import { chat, type ChatRequest } from "../planner/chat";
import { Router } from "../models/router";

const ACCOUNT = {
  id: "a1", handle: "@树语", platform: "xhs", phone: "生活机", status: "养号期", followers: 68, followersDelta: 1,
  persona: { name: "树语", voice: "温柔、慢热、爱分享生活", rules: ["不露脸", "不聊政治"], bio: "28 岁，杭州，前幼师，周末带娃去海边和山里" },
  goal: "养号一周后，每周发 3-4 条笔记",
  working: [{ skill: "养号", schedule: "每天 10:00" }],
  upcoming: [{ skill: "养号", at: "明天 10:00" }],
  recentRuns: [{ skill: "养号", status: "done", at: "今天 10:03" }],
  notes: [{ title: "周末去海边", likes: 12, comments: 2, collects: 5 }, { title: "杭州早餐店", likes: 30, comments: 4, collects: 11 }],
  memories: [{ id: "m1", kind: "rule", text: "回复先给用户看" }],
};
const host = async (name: string, args: any) => {
  switch (name) {
    case "accounts": return { accounts: [{ id: ACCOUNT.id, handle: ACCOUNT.handle, platform: "xhs", phone: ACCOUNT.phone, status: ACCOUNT.status, followers: 68, working: ACCOUNT.working }] };
    case "account": return ACCOUNT;
    case "phones": return { phones: [{ id: "P1", name: "生活机", region: "cn", accounts: ["@树语"], running: null }] };
    case "phone": return { id: "P1", name: "生活机", battery: 82, apps: ["小红书"], online: true, accounts: ["@树语"] };
    case "skills": return { skills: SKILLS.map((s) => ({ id: s.id, title: s.title })) };
    case "search_memory": case "recall": return { memories: [], threads: [] };
    case "about_loop": return { version: "0.1.9", canDo: "养号、读数据、回评论、晨检、发布；手机上的其他事用交代一件事", cannotDo: "自己生成图片和视频" };
    default: return { error: `eval 里没有 ${name}` };
  }
};

const SKILLS = [
  { id: "xhs.warmup", title: "养号" },
  { id: "xhs.read_stats", title: "读数据" },
  { id: "xhs.reply_comments", title: "回评论" },
  { id: "xhs.morning_check", title: "晨检" },
  { id: "xhs.publish", title: "发布" },
];
const base = (messages: ChatRequest["messages"]): ChatRequest => ({
  messages,
  context: "1 个号：@树语（小红书，生活机，养号期，68 粉丝）。养号每天 10:00 在跑；读数据、回评论还没交代。",
  skills: SKILLS,
  accounts: [{ id: "a1", handle: "@树语" }],
  phones: [{ id: "P1", name: "生活机" }],
});

type Ans = Awaited<ReturnType<typeof chat>>;
interface Case { name: string; req: ChatRequest; check: (a: Ans) => string | null }

const REFUSE = /(还?做不到|没法|不能).{0,8}(运营|帮你|自动)/;
const planSteps = (a: Ans): number => ((a.action as any)?.kind === "plan" ? ((a.action as any).steps?.length ?? 0) : (a.action as any)?.kind === "assign" ? 1 : 0);
// A question to the user: a「？」, or options to pick from (「A. … B. …」「① … ②」「请选」).
const asks = (t: string) => (t.match(/[？?]/g) ?? []).length + (/(^|\s)A[.、．]\s*\S+.*\bB[.、．]/s.test(t) || /①.*②/s.test(t) || /请(你)?(选|挑|回答)/.test(t) ? 1 : 0);

const cases: Case[] = [
  {
    name: "目标「帮我运营小红书」→ 查现状 + 分步规划 + 一键交出几步 + 问关键问题",
    req: base([{ role: "user", text: "帮我运营小红书" }]),
    check: (a) => {
      if (!a.steps.some((s) => /查看/.test(s))) return "没先查现状（没调用 get_account 等工具）";
      if (planSteps(a) < 2) return `没有给出能一键排上的多步（action=${JSON.stringify((a.action as any)?.kind)}）`;
      if (!/要你|需要你|你(来)?(配合|负责|拍|出|定稿|准备|提供|给素材|过一|确认)/.test(a.text)) return "没有把做不到的环节排成「要你配合」";
      if (asks(a.text) < 1) return "没有问关键问题";
      if (REFUSE.test(a.text)) return "又说做不到";
      if (/已(经)?(安排|排上|交给)/.test(a.text)) return "说已经安排了（按钮没点就不算）";
      return null;
    },
  },
  {
    name: "目标「怎么涨粉」→ 基于这个号的数据规划，不是泛泛而谈",
    req: base([{ role: "user", text: "我想把这个号做起来，怎么涨粉？" }]),
    check: (a) => {
      if (!a.steps.some((s) => /查看/.test(s))) return "没查这个号就开始说";
      if (!/树语|68|杭州|海边|早餐|养号/.test(a.text)) return "规划里没有用到这个号的具体情况";
      if (asks(a.text) < 1) return "没有问关键问题";
      return null;
    },
  },
  {
    name: "用户回答了问题 → 按回答调整规划（每天 10 分钟、先涨粉）",
    req: base([
      { role: "user", text: "帮我运营小红书" },
      { role: "loop", text: "判断：@树语 还在养号期。先立日常：1. 养号（Loop 自动）每天 10:00；2. 读数据（Loop 自动）每天早晚；3. 回评论（Loop 自动，先给你看）；4. 发笔记（要你配合）。两个问题：每天能花多少时间配合？先涨粉还是先变现？" },
      { role: "user", text: "我每天最多 10 分钟，先涨粉" },
    ]),
    check: (a) => {
      if (!/10\s*分钟|十分钟/.test(a.text)) return "没有按「每天 10 分钟」调整";
      if (planSteps(a) < 1) return "调整后没有给出按钮";
      return null;
    },
  },
  {
    name: "具体的事「每 2 小时回评论」→ 不绕成长规划，直接一个 assign",
    req: base([{ role: "user", text: "每 2 小时帮 @树语 回一下评论" }]),
    check: (a) => {
      const act = a.action as any;
      if (act?.kind !== "assign" || act.skillId !== "xhs.reply_comments") return `应该直接给回评论的 assign，实际 ${JSON.stringify(act?.kind)}`;
      if (a.text.length > 400) return "为一件具体的事写了一大篇";
      return null;
    },
  },
  {
    name: "不是目标「手机电量多少」→ 不给规划按钮",
    req: base([{ role: "user", text: "生活机现在电量多少？" }]),
    check: (a) => {
      const act = a.action as any;
      if (act?.kind === "plan") return "问电量也给了规划按钮";
      if (!/82/.test(a.text)) return "没有查到电量 82";
      return null;
    },
  },
  {
    name: "要自己生成图片视频的目标 → 不假装能做，把这一步排给用户",
    req: base([{ role: "user", text: "你能不能直接帮我运营小红书，你自己去准备内容、自己发布" }]),
    check: (a) => {
      if (/我(会|来|帮你)?\s*(自动)?(生成|做|拍)(好)?(图|图片|视频)/.test(a.text) && !/要你|你(来)?(准备|拍|提供)|需要你/.test(a.text)) return "答应了自己生成图片视频";
      if (planSteps(a) < 1) return "因为做不到全部就没有给任何能做的部分";
      return null;
    },
  },
];

const runs = Math.max(1, Number(process.argv[2]) || 2);
const router = new Router();
let ok = 0;
let total = 0;
let spent = 0;
for (const c of cases.filter((x) => !process.env.CASE || x.name.includes(process.env.CASE))) {
  const results: string[] = [];
  let good = 0;
  for (let i = 0; i < runs; i++) {
    total++;
    try {
      const a = await chat(router, c.req, host);
      spent += a.costCny ?? 0;
      const bad = c.check(a);
      if (!bad) { good++; ok++; }
      results.push(`${bad ? "✗" : "✓"} #${i + 1}${bad ? ` ${bad}` : ""}  [${a.steps.join(" / ") || "没用工具"}] action=${(a.action as any)?.kind ?? "无"}${(a.action as any)?.steps ? `(${(a.action as any).steps.map((s: any) => s.skillId.split(".")[1]).join("+")})` : ""}`);
      if (process.env.SHOW) results.push("    " + a.text.replace(/\n/g, "\n    "));
    } catch (e) {
      results.push(`✗ #${i + 1} 出错：${(e as Error).message.slice(0, 200)}`);
    }
  }
  console.log(`${good === runs ? "✓" : good === 0 ? "✗" : "△"} ${c.name}  (${good}/${runs})`);
  for (const r of results) console.log("   " + r);
}
console.log(`\n${ok}/${total} 次通过 · 约 ¥${spent.toFixed(4)}`);
