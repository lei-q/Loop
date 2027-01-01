import { afterAll, expect, test } from "bun:test";
const React = require("react") as typeof import("react");
const { renderToStaticMarkup } = require("react-dom/server");
import { getTransport, setTransport, type HostEvent } from "../src/loop/transport";
import type { ChatInflight, MessageView, ThinkingItem } from "../src/loop/api";
import type { Ctx } from "../src/loop/LoopApp";

const original = getTransport();
const values = new Map<string, string>();
const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) };
const events = new Map<string, Set<(event: HostEvent<any>) => void>>();
const emit = (name: string, payload: object) => events.get(`loop://chat-${name}`)?.forEach(f => f({ payload }));
let snapshot: Promise<ChatInflight | null> = Promise.resolve(null);
let messages: MessageView[] = [];
const globals = { sessionStorage: storage, localStorage: storage, window: globalThis, location: { search: "" } };
const previous = Object.fromEntries(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
Object.assign(globalThis, globals);
setTransport({
  async listen(name, fn) {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name)!.add(fn);
    return () => events.get(name)!.delete(fn);
  },
  async call<T>(cmd: string) {
    if (cmd === "loop_chat_inflight") return await snapshot as T;
    if (cmd === "loop_messages") return messages as T;
    return [] as T;
  },
});
const sync = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, get) => sync(subscribe, get, get);
const { Chat, ThinkingBlock } = await import("../src/loop/pages/Chat");
const { ChatActivity, progressTimeline } = await import("../src/loop/pages/ChatActivity");
const { select, shouldSubmitChatEnter } = await import("../src/loop/pages/chatStore");
const { checkLive } = await import("../src/mobile/live");
afterAll(async () => {
  await Bun.sleep(0);
  React.useSyncExternalStore = sync;
  setTransport(original);
  for (const [key, descriptor] of Object.entries(previous)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const skills = "正在判断需要哪些技能";
const tools = "正在判断需要哪些工具";
const steps = (...labels: string[]) => labels.map(label => ({ t: "step" as const, label }));
const expanded = (timeline: ThinkingItem[], live = true) => renderToStaticMarkup(
  React.createElement(ThinkingBlock, { timeline, open: true, live }),
);
const activity = (timeline: ThinkingItem[]) => renderToStaticMarkup(React.createElement(ChatActivity, {
  pending: { timeline, threadId: "t", text: "", at: 1 }, reviewing: false, stopping: false, running: false,
}));
const visible = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s/g, "");

test("expanded live and saved progress fold interleaved analysis only until the next action or thought", () => {
  const burst = steps(skills, tools, skills, tools);
  const timeline = [...burst, ...steps("读取甲", "读取甲", "读取乙", "技能分析失败"), ...burst,
    { t: "think" as const, text: "检查结果" }, ...burst];
  const folded = progressTimeline(timeline);
  expect(folded.filter(x => x.t === "step").map(x => x.label)).toEqual([
    skills, tools, "读取甲", "读取甲", "读取乙", "技能分析失败", skills, tools, skills, tools,
  ]);
  for (const live of [true, false]) {
    const html = expanded(folded, live);
    expect(visible(html)).toEndWith(`${skills}${tools}读取甲读取甲读取乙技能分析失败${skills}${tools}检查结果${skills}${tools}`);
    expect(html.match(/class="think-s"/g)).toHaveLength(10);
  }
  expect(visible(expanded(progressTimeline(burst)))).toEndWith(skills + tools);
});

test("thinking timeline renders public Markdown but keeps steps separate", () => {
  const html = expanded([
    { t: "think", text: "**公开说明**：已核对 `参数`" },
    { t: "step", label: "读取结果" },
  ], false);
  expect(html).toContain("公开说明");
  expect(html).toContain('class="md-ic"');
  expect(html).toContain("读取结果");
  expect(html).toContain('class="think-s"');
});

test("activity shows current analysis once, reserving recent steps for operations and failures", () => {
  const burst = steps(skills, tools, skills, tools);
  const html = activity(burst);
  expect(visible(html).match(/正在判断需要哪些(?:技能|工具)/g)).toEqual([tools]);
  expect(html).not.toContain("activity-steps");
  const mixed = activity([...steps("读取甲", "读取乙", "技能分析失败"), ...burst]);
  expect(visible(mixed)).toContain("正在处理正在判断需要哪些工具");
  expect(visible(mixed)).toEndWith("读取甲读取乙技能分析失败");
});

// Render the real desktop chat against the same external store snapshots as the client.
function render() {
  const ctx = { browser: {}, identities: [], installed: [], phones: [] } as unknown as Ctx;
  return renderToStaticMarkup(React.createElement(Chat, { ctx, tick: 0, data: null }));
}

test("Enter submits only after IME composition ends, while Shift+Enter stays a newline", () => {
  expect(shouldSubmitChatEnter("Enter", false, true)).toBe(false);
  expect(shouldSubmitChatEnter("Enter", false, false)).toBe(true);
  expect(shouldSubmitChatEnter("Enter", true, false)).toBe(false);
  expect(shouldSubmitChatEnter("a", false, false)).toBe(false);
});

test("desktop displays the phone task reply without a local question or a duplicate bubble", () => {
  const task = { threadId: "phone", key: "task" };
  select(task.threadId);
  render();
  emit("start", task);
  const chunk = { ...task, seq: 1, reset: false, delta: "任务的实时回应" };
  emit("delta", chunk);
  emit("delta", chunk);
  const html = render();
  expect(html.match(/任务的实时回应/g)).toHaveLength(1);
  expect(html).not.toContain('class="msg u"');
  expect(html).toContain("停止");
  emit("done", task);
  expect(render()).not.toContain("任务的实时回应");
});
