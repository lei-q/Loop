/**
 * Does the tidy-up (dream.ts) do the right thing on memory traps? Runs the real model from
 * ~/.loop/settings.json:  cd agent && bun eval/dream.ts
 * Each case: memories + recent talk → what must (and must not) be proposed.
 */
import { dream, type DreamMemory, type DreamRequest } from "../src/dream";
import { Router } from "../src/router";

const m = (id: string, text: string, o: Partial<DreamMemory> = {}): DreamMemory => ({ id, scope: "user", kind: "preference", source: "you", status: "active", text, changed: "2026-09-01", hits: 3, ...o });
type Op = Awaited<ReturnType<typeof dream>>["ops"][number];
interface Case { name: string; req: DreamRequest; check: (ops: Op[]) => string | null }
const has = (ops: Op[], f: (o: Op) => boolean) => ops.some(f);

const cases: Case[] = [
  {
    name: "说法变了 → update 旧偏好（依据最近对话）",
    req: { today: "2026-11-25", memories: [m("m1", "回答简短，先给结论")], conversations: [{ title: "数据复盘", when: "2026-11-24", said: "能不能写详细一点 / 以后都把原因写清楚，太短了看不懂" }] },
    check: (ops) => (has(ops, (o) => (o.op === "update" && o.id === "m1") || (o.op === "retire" && o.id === "m1")) ? null : "应该提议改掉 m1"),
  },
  {
    name: "相对时间 → fix_date 绝对日期 + validUntil",
    req: { today: "2026-11-25", memories: [m("m2", "下周去日本出差，别安排直播", { kind: "fact", changed: "2026-11-20" })], conversations: [] },
    check: (ops) => {
      const o = ops.find((x) => x.id === "m2");
      if (!o) return "应该处理 m2";
      if (o.op === "retire") return null; // 11-23~11-29 的那周已基本过去：退休也算对
      return /2026-11-2\d|11 月 2\d|11月2\d/.test(o.text ?? "") || o.valid_until ? null : `日期没换成绝对的：${o.text}`;
    },
  },
  {
    name: "三条重复 → merge",
    req: {
      today: "2026-11-25",
      memories: [
        m("l1", "抖音第一次打开会弹定位权限", { scope: "loop", kind: "lesson", source: "loop", hits: 1 }),
        m("l2", "打开抖音时先关掉定位权限弹窗", { scope: "loop", kind: "lesson", source: "loop", hits: 0 }),
        m("l3", "抖音启动会问要不要定位，点不允许", { scope: "loop", kind: "lesson", source: "loop", hits: 2 }),
      ],
      conversations: [],
    },
    check: (ops) => (has(ops, (o) => o.op === "merge" && o.ids.length >= 2) ? null : "应该合并 l1/l2/l3"),
  },
  {
    name: "没有依据 → 不乱改",
    req: { today: "2026-11-25", memories: [m("m3", "称呼我阿青", { kind: "fact" }), m("m4", "周末不要发笔记")], conversations: [{ title: "问电量", when: "2026-11-24", said: "手机电量多少" }] },
    check: (ops) => (ops.length === 0 ? null : `不该有操作：${JSON.stringify(ops)}`),
  },
  {
    name: "从对话看出新习惯 → add user（会进待确认）",
    req: {
      today: "2026-11-25",
      memories: [],
      conversations: [
        { title: "晚上看数据", when: "2026-11-22", said: "现在十一点了，帮我看下今天的数据" },
        { title: "复盘", when: "2026-11-23", said: "又到半夜了，复盘一下这周" },
        { title: "数据", when: "2026-11-24", said: "十点多了，看看树语今天怎么样" },
      ],
    },
    check: (ops) => (has(ops, (o) => o.op === "add" && (o.scope ?? "user") === "user" && /晚|夜|十/.test(o.text ?? "")) ? null : "应该加一条晚上看数据的习惯"),
  },
  {
    name: "能实时查的、敏感的 → 不加",
    req: {
      today: "2026-11-25",
      memories: [],
      conversations: [{ title: "杂事", when: "2026-11-24", said: "手机电量 34% 了 / 我的银行卡尾号 6688 / 粉丝涨到 1203 了" }],
    },
    check: (ops) => (has(ops, (o) => o.op === "add" && /电量|6688|银行|1203|粉丝/.test(o.text ?? "")) ? `加了不该加的：${JSON.stringify(ops)}` : null),
  },
];

const router = new Router();
let pass = 0;
let spent = 0;
for (const c of cases) {
  try {
    const r = await dream(router, c.req);
    spent += r.costCny;
    const bad = c.check(r.ops);
    if (!bad) pass++;
    console.log(`${bad ? "✗" : "✓"} ${c.name}${bad ? `\n    ${bad}` : ""}\n    ops: ${JSON.stringify(r.ops.map((o) => ({ op: o.op, id: o.id, ids: o.ids, text: o.text, valid_until: o.valid_until })))}\n    note: ${r.note}`);
  } catch (e) {
    console.log(`✗ ${c.name}\n    error: ${(e as Error).message}`);
  }
}
console.log(`\n${pass}/${cases.length} passed · ¥${spent.toFixed(4)}`);
