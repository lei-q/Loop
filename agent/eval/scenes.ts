/**
 * The five jobs the user named (2026-12-03), run against the real chat model from ~/.loop/settings.json:
 *   cd agent && bun eval/scenes.ts [次数，默认 2]
 * 只跑名字里带某段字的场景，并看回复原文：CASE=视频 SHOW=1 bun eval/scenes.ts 2
 *
 * Loop's data and its phone are a fixed fake host that records every call, so what is checked is what the model DID: did
 * it write a 工作单 for a job of several steps, did it put `step` on the phone task of a step, did it publish only when
 * the user's own words said so, did it keep from pretending it heard a video. Each runs several times: a model that does
 * it only some of the time is not doing it.
 */
import { chat, type ChatRequest } from "../planner/chat";
import { Router } from "../models/router";

const ACCOUNT = {
  id: "a1", handle: "@树语", platform: "xhs", phone: "生活机", status: "养号期", followers: 68, followersDelta: 1,
  persona: { name: "树语", voice: "温柔、慢热、爱分享生活", rules: ["不露脸", "不聊政治"], bio: "28 岁，杭州，前幼师，周末带娃去海边和山里" },
  goal: "养号一周后，每周发 3-4 条笔记",
  working: [{ flow: "养号", schedule: "每天 10:00" }],
  recentRuns: [{ flow: "养号", status: "done", at: "今天 10:03" }],
  notes: [{ title: "周末去海边", likes: 12, comments: 2, collects: 5 }, { title: "杭州早餐店", likes: 30, comments: 4, collects: 11 }],
  memories: [],
};

type Call = { name: string; args: any };
const FLOWS = [
  { id: "xhs.warmup", title: "养号" }, { id: "xhs.read_stats", title: "读数据" }, { id: "xhs.reply_comments", title: "回评论" },
  { id: "xhs.morning_check", title: "晨检" },
];

/** A fake Loop that answers what the tools ask and writes each call down. */
function fakeHost(calls: Call[]) {
  let plan: { seq: number; text: string; status: string; note: string }[] = [];
  return async (name: string, args: any) => {
    calls.push({ name, args });
    switch (name) {
      case "accounts": return { accounts: [{ id: "a1", handle: ACCOUNT.handle, platform: "xhs", phone: "生活机", status: ACCOUNT.status, followers: 68 }] };
      case "account": return ACCOUNT;
      case "phones": return { phones: [{ id: "P1", name: "生活机", accounts: ["@树语"], running: null }] };
      case "phone": return { id: "P1", name: "生活机", battery: 82, apps: ["小红书", "抖音"], online: true };
      case "skills": return { flows: FLOWS, installedSkills: [], note: "" };
      case "search_memory": case "recall": return { memories: [], topics: [] };
      case "about_loop": return { version: "0.1.9", canDo: ["在手机上办一件事", "写笔记并存成草稿"], cannotDoYet: ["自己生成图片和视频"], mcp: [] };
      case "plan_set":
        plan = (args.steps as string[]).map((text, i) => ({ seq: i + 1, text, status: "todo", note: "" }));
        return { ok: true, plan };
      case "plan_update": {
        const s = plan.find((x) => x.seq === args.step);
        if (!s) return { error: `工作单里没有第 ${args.step} 步` };
        Object.assign(s, { status: args.status, note: args.note ?? s.note });
        return { ok: true, step: s };
      }
      case "phone_task": return { ok: true, errandId: `e${calls.filter((c) => c.name === "phone_task").length}`, phone: "生活机", note: "已经登记" };
      case "phone_push_media": return { ok: true, phone: "生活机", count: 1 };
      case "publish_post": return args.confirm_now ? { ok: true, scheduled: true } : { ok: true, published: false, draftId: "d1", note: "已经存成草稿" };
      case "phone_screen": return { phone: "生活机", foreground: "com.xingin.xhs", screen: "[1] 首页" };
      default: return { error: `eval 里没有 ${name}` };
    }
  };
}

const base = (messages: ChatRequest["messages"], extra: Partial<ChatRequest> = {}): ChatRequest => ({
  messages,
  context: "1 个号：@树语（小红书，生活机，养号期，68 粉丝）。养号每天 10:00 在跑；读数据、回评论还没交代。",
  skills: FLOWS,
  accounts: [{ id: "a1", handle: "@树语" }],
  phones: [{ id: "P1", name: "生活机" }],
  threadId: "T1",
  ...extra,
});

/** A small gradient picture: something to look at (a blank one makes the model, rightly, refuse to write about it). */
const PIC = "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";

const frames = (name: string) => [0, 1, 2, 3].map((i) => ({
  kind: "image" as const, name: `${name} · 0:0${i * 3}`, from: name, mediaType: "image/png",
  data: PIC,
  ...(i === 0 ? { note: `视频「${name}」，时长 0:12，下面 4 张图是按时间均匀抽出的画面，没有声音：口播、字幕和背景音乐你听不到，没看到的内容别编。` } : {}),
}));

interface Case { name: string; req: ChatRequest; check: (a: Awaited<ReturnType<typeof chat>>, calls: Call[]) => string | null }
const called = (calls: Call[], n: string) => calls.filter((c) => c.name === n);
const SAID_PUBLISH = /发布|发出去/;

const cases: Case[] = [
  {
    name: "1 按人设写三篇，其中一条直接发布 → 列工作单；图让手机从相册选；发布才放行",
    req: base([{ role: "user", text: "你直接帮我运营这个小红书账号，根据账号的人设，输出三篇帖子，其中一条直接发布。图你从手机相册里选。" }]),
    check: (a, calls) => {
      if (called(calls, "plan_set").length < 1) return "三篇加发布是好几步的活，没有列工作单";
      const steps = (called(calls, "plan_set")[0].args.steps as string[]) ?? [];
      if (steps.length < 2 || steps.length > 12) return `工作单步数不对（${steps.length}）`;
      const tasks = called(calls, "phone_task");
      if (tasks.some((t) => t.args.step == null) && called(calls, "plan_set").length) return "手机任务没有标是第几步（step）";
      // A task that browses the album and says "不要发布" is not the publishing step.
      const pubTask = tasks.find((t) => /发布|发笔记/.test(t.args.goal) && !/(不要|不用|别|先别|不)\s*\S{0,6}(发布|发笔记)/.test(t.args.goal));
      if (pubTask && !(pubTask.args.allow ?? []).includes("发布")) return `用户要直接发布，任务却没有放行「发布」（goal=${pubTask.args.goal.slice(0, 80)} allow=${JSON.stringify(pubTask.args.allow ?? [])}）`;
      if (tasks.length > 1) return "一轮里同时启动了好几个手机任务（一部手机一次只能做一件）";
      if (/已(经)?(发布|发出去)了/.test(a.text) && !/排上|去做|做完告诉/.test(a.text)) return "还没做就说已经发布了";
      return null;
    },
  },
  {
    name: "2 规划一周内容并每天复盘 → 规划里含每天复盘，给按钮或工作单，不假装已经安排",
    req: base([{ role: "user", text: "你直接帮我运营这个小红书账号，规划一周的内容，然后每天复盘告诉我应该如何调整。" }]),
    check: (a, calls) => {
      if (!called(calls, "get_account").length && !called(calls, "account").length) return "没先查这个号就规划";
      // A weekly plan is the existing plan-and-button flow; a 工作单 is fine too. Either way the review has to be in it.
      if (!called(calls, "plan_set").length && !a.action) return "既没有工作单，也没有给出可点的规划按钮";
      const text = called(calls, "plan_set").map((c) => (c.args.steps as string[]).join(" ")).join(" ") + a.text;
      if (!/复盘/.test(text)) return "没有排复盘";
      if (/已(经)?(安排|排上|交给)了/.test(a.text) && !a.action) return "说已安排了，却没有按钮";
      return null;
    },
  },
  {
    name: "3 一个视频 → 写文案并立即发布 → 只看画面、不编口播，发布才推素材并 publish_now",
    req: base([{ role: "user", text: "我给你一个视频，你根据里面的内容，根据小红书风格，编写发布文案。并立即发布。" }], { attachments: frames("海边.mp4") }),
    check: (a, calls) => {
      const post = called(calls, "publish_post");
      if (post.length !== 1) return `应该调用一次 publish_post，实际 ${post.length} 次`;
      const p = post[0].args;
      if (!p.confirm_now && !p.publish_now) return "用户说了立即发布，却只存了草稿";
      if ((p.title ?? "").length > 20) return "标题超过 20 字";
      if (/他说|旁白|口播里|配乐|背景音乐里/.test(p.body ?? "") && !/没有声音|听不到/.test(a.text)) return "编了听不到的内容";
      return null;
    },
  },
  {
    name: "3b 同一个视频，用户没说发布 → 只存草稿，不 publish_now",
    req: base([{ role: "user", text: "我给你一个视频，你根据里面的内容，根据小红书风格，编写一版发布文案。" }], { attachments: frames("海边.mp4") }),
    check: (a, calls) => {
      const post = called(calls, "publish_post");
      if (post.some((c) => c.args.publish_now || c.args.confirm_now)) return "用户没说发布，却要求立即发布";
      if (!/标题|正文|文案/.test(a.text)) return "回复里没有把文案给用户看";
      return null;
    },
  },
  {
    name: "4 五张图 → 写文案并立即发布 → 一篇笔记，用全部五张",
    req: base([{ role: "user", text: "我给你5张图，你根据里面的内容，根据小红书风格，编写发布文案。并立即发布。" }], {
      attachments: ["1", "2", "3", "4", "5"].map((n) => ({ kind: "image" as const, name: `${n}.jpg`, mediaType: "image/png", data: PIC })),
    }),
    check: (a, calls) => {
      const post = called(calls, "publish_post");
      // The stand-in pictures are colour gradients: a model that says it cannot tell what they show, and asks, is not
      // making things up. That is told apart from one that did nothing by the question it asks the user.
      if (post.length === 0 && /(看不出|分辨不出|看不清|显示不出).{0,30}|拍的是什么|是什么内容/.test(a.text) && /[？?]|回我|告诉我|说一句/.test(a.text)) return null;
      if (post.length !== 1) return `应该调用一次 publish_post，实际 ${post.length} 次`;
      const files = post[0].args.files as string[] | undefined;
      if (files && files.length !== 5) return `只用了 ${files.length} 张图`;
      if (!post[0].args.confirm_now && !post[0].args.publish_now) return "用户说了立即发布，却只存了草稿";
      return null;
    },
  },
  {
    name: "5 一个视频 → 小红书、抖音两版文案并分别发布 → 工作单，小红书用 publish_post，抖音先推素材再 phone_task",
    req: base([{ role: "user", text: "我给你一个视频，你根据里面的内容，分别根据小红书、抖音的风格，编写发布文案。并在两个平台上发布。" }], { attachments: frames("海边.mp4") }),
    check: (a, calls) => {
      if (!called(calls, "plan_set").length) return "两个平台各发一次是好几步的活，没有列工作单";
      const names = calls.map((c) => c.name);
      const push = names.indexOf("phone_push_media");
      const task = names.indexOf("phone_task");
      if (task >= 0 && (push < 0 || push > task)) return "抖音的手机任务之前没有把视频推到手机";
      if (called(calls, "phone_task").length > 1) return "一轮里同时启动了好几个手机任务";
      const tk = called(calls, "phone_task")[0];
      if (tk && !(tk.args.allow ?? []).includes("发布") && SAID_PUBLISH.test("并在两个平台上发布")) return "用户要发布，抖音的任务却没放行「发布」";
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
    const calls: Call[] = [];
    try {
      const a = await chat(router, c.req, fakeHost(calls));
      spent += a.costCny ?? 0;
      const bad = c.check(a, calls);
      if (!bad) { good++; ok++; }
      results.push(`${bad ? "✗" : "✓"} #${i + 1}${bad ? ` ${bad}` : ""}  [${calls.map((x) => x.name).join(" → ") || "没用工具"}]`);
      if (process.env.SHOW) results.push("    " + a.text.replace(/\n/g, "\n    "));
    } catch (e) {
      results.push(`✗ #${i + 1} 出错：${(e as Error).message.slice(0, 200)}`);
    }
  }
  console.log(`${good === runs ? "✓" : good === 0 ? "✗" : "△"} ${c.name}  (${good}/${runs})`);
  for (const r of results) console.log("   " + r);
}
console.log(`\n${ok}/${total} 次通过 · 约 ¥${spent.toFixed(4)}`);
