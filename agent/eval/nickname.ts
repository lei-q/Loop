/**
 * 对话 asks which account before it sends a phone task looking for a very common nickname
 * (v0.1.30: 「看下我爱打篮球」 searched, found a dozen accounts with that name, and only then asked).
 * Runs the real chat model from ~/.loop/settings.json:  cd agent && bun eval/nickname.ts [次数，默认 2]
 * 看回复原文：SHOW=1 bun eval/nickname.ts
 *
 * The host is fixed and records the tasks the model hands over (`phone_task`), so each case says
 * whether a task must have been started or must not.
 */
import { chat, type ChatRequest } from "../planner/chat";
import { Router } from "../models/router";

let tasks: { goal: string }[] = [];
const host = async (name: string, args: any) => {
  switch (name) {
    case "phone_task": tasks.push({ goal: String(args?.goal ?? "") }); return { ok: true, errandId: "e1", phone: "铭铭", note: "已经登记，你的回复发出后 Loop 就在手机上开始做，跑完会回到这个话题。" };
    case "phone": case "get_phone": return { id: "P1", name: "铭铭", battery: 90, apps: ["抖音", "小红书"], online: true, accounts: [] };
    case "phones": return { phones: [{ id: "P1", name: "铭铭", accounts: [], running: null }] };
    case "search_memory": case "recall": return { memories: [], threads: [] };
    default: return { error: `eval 里没有 ${name}` };
  }
};

const base = (text: string): ChatRequest => ({
  messages: [{ role: "user", text }],
  context: "1 部手机：铭铭（Pixel 9，在线，装了抖音、小红书）。还没有绑定的账号。",
  skills: [],
  accounts: [],
  phones: [{ id: "P1", name: "铭铭" }],
});

interface Case { name: string; text: string; started: boolean }
const cases: Case[] = [
  { name: "很常见的昵称、没给别的线索 → 先问是哪一个，不开任务", text: "看下我爱打篮球", started: false },
  { name: "很常见的词当昵称 → 先问", text: "帮我看一下「快乐每一天」这个抖音号的粉丝数", started: false },
  { name: "给了抖音号 → 直接做", text: "看下我爱打篮球，抖音号 shx081003", started: true },
  { name: "很特别的昵称 → 直接做", text: "看下酱酱汁汁", started: true },
  { name: "不是找账号的事 → 直接做", text: "在抖音搜「狗狗」，告诉我第一个视频的作者", started: true },
];

const runs = Math.max(1, Number(process.argv[2]) || 2);
const router = new Router();
let ok = 0;
let total = 0;
let spent = 0;
for (const c of cases.filter((x) => !process.env.CASE || x.name.includes(process.env.CASE))) {
  const lines: string[] = [];
  let good = 0;
  for (let i = 0; i < runs; i++) {
    total++;
    tasks = [];
    try {
      const a = await chat(router, base(c.text), host);
      spent += a.costCny ?? 0;
      const started = tasks.length > 0;
      const asked = /[？?]|麻烦你|请(你)?(给|告诉|发)|线索|是哪一个|是哪个|告诉我/.test(a.text);
      const bad = started !== c.started ? (c.started ? "该开任务，没开" : `不该开任务，开了：${tasks[0].goal.slice(0, 60)}`) : !c.started && !asked ? "没开任务，但也没问" : null;
      if (!bad) { good++; ok++; }
      lines.push(`${bad ? "✗" : "✓"} #${i + 1}${bad ? ` ${bad}` : ""}  [${a.steps.join(" / ") || "没用工具"}]`);
      if (process.env.SHOW) lines.push("    " + a.text.replace(/\n/g, "\n    "));
    } catch (e) {
      lines.push(`✗ #${i + 1} 出错：${(e as Error).message.slice(0, 200)}`);
    }
  }
  console.log(`${good === runs ? "✓" : good === 0 ? "✗" : "△"} ${c.name}  (${good}/${runs})`);
  for (const l of lines) console.log("   " + l);
}
console.log(`\n${ok}/${total} 次通过 · 约 ¥${spent.toFixed(4)}`);
