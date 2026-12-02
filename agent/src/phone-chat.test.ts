import { describe, expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chatPi, type ChatRequest } from "./chat";

const faux = () => {
  const core = createFauxCore({});
  const route = { model: core.getModel(), api: { stream: core.stream, streamSimple: core.streamSimple }, apiKey: "k", route: { model: "faux", price: { input: 1, cachedInput: 0.1, output: 2 } } };
  return { core, route: route as never };
};

const NOTICE = "（系统通知，不是用户说的话）你之前启动的手机任务结束了。\n```json\n[{\"status\":\"done\",\"result\":\"1. 小咕噜 30.9万\"}]\n```";

const base: ChatRequest = {
  messages: [{ role: "user", text: "打开抖音搜猫咪，整理前 5 个视频" }],
  context: "今天一句话：都好",
  skills: [],
  accounts: [{ id: "a1", handle: "@树语" }],
  phones: [{ id: "P1", name: "铭铭" }],
  threadId: "T1",
};

describe("对话级：一句话交代手机上的事", () => {
  test("S1 the model hands the task over itself: no button, the promise to tell is kept, the lookup is kept for later", async () => {
    const { core, route } = faux();
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_task", { goal: "在抖音搜猫咪，整理前 5 个视频的标题、作者、点赞数", app: "com.ss.android.ugc.aweme", brief: "用户想看猫咪视频的热度" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("我去抖音搜「猫咪」整理前 5 个视频，做完告诉你。"),
    ]);
    const asked: [string, unknown][] = [];
    const host = async (n: string, a: unknown) => { asked.push([n, a]); return { ok: true, errandId: "e1" }; };
    const r = await chatPi({} as never, base, "chat", host, undefined, route);
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toBe("phone_task");
    expect(asked[0][1]).toMatchObject({ goal: expect.stringContaining("猫咪"), app: "com.ss.android.ugc.aweme", brief: "用户想看猫咪视频的热度", allow: [], _thread: "T1" });
    // No button to press, and "做完告诉你" is a promise the task keeps (Loop is woken when it ends).
    expect(r.action).toBeNull();
    expect(r.text).toBe("我去抖音搜「猫咪」整理前 5 个视频，做完告诉你。");
    expect(r.steps).toEqual(["交给手机去做：在抖音搜猫咪，整理前 5 个视频的标题、"]);
    expect(r.toolLog).toHaveLength(1);
    expect(r.toolLog[0]).toMatchObject({ name: "phone_task", isError: false, result: expect.stringContaining("e1") });
  });

  test("S1b a submit button the user never asked for does not reach the task", async () => {
    const { core, route } = faux();
    core.setResponses([
      fauxAssistantMessage([fauxToolCall("phone_task", { goal: "搜猫咪并关注第一个作者", allow: ["关注"] })], { stopReason: "toolUse" }),
      fauxAssistantMessage("好，我去搜，做完告诉你。"),
    ]);
    const asked: [string, unknown][] = [];
    await chatPi({} as never, base, "chat", async (n, a) => { asked.push([n, a]); return { ok: true, errandId: "e2" }; }, undefined, route);
    expect(asked[0][1]).toMatchObject({ allow: [] });
  });

  test("S2 woken by a finished task, the model goes on with its result and may start the next step", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([
      (ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage([fauxToolCall("add_memory", { account: "a1", kind: "pattern", text: "猫咪视频点赞普遍 3 万以上" })], { stopReason: "toolUse" }); },
      fauxAssistantMessage("记下了：猫咪视频点赞普遍 3 万以上。"),
    ]);
    const asked: string[] = [];
    const req: ChatRequest = { ...base, messages: [...base.messages, { role: "loop", text: "我去做了，做完告诉你。" }, { role: "user", text: NOTICE }], wake: { last: false, depth: 1 } };
    const r = await chatPi({} as never, req, "chat", async (n) => { asked.push(n); return { ok: true }; }, undefined, route);
    expect(asked).toEqual(["add_memory"]);
    expect(r.text).toBe("记下了：猫咪视频点赞普遍 3 万以上。");
    // The notice reaches the model as the last message, and the tools that start work are still there.
    expect(seen).toContain("系统通知");
    expect(seen).toContain('"name":"phone_task"');
  });

  test("S3 on the last turn the chain allows, the tools that start more work are not there at all", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("先停在这里：第一轮结果已经出来了，要继续的话跟我说一声。"); }]);
    const req: ChatRequest = { ...base, messages: [...base.messages, { role: "user", text: NOTICE }], wake: { last: true, depth: 3 } };
    await chatPi({} as never, req, "chat", async () => ({ ok: true }), undefined, route);
    expect(seen).not.toContain('"name":"phone_task"');
    expect(seen).not.toContain('"name":"run_skill"');
    // Looking is still allowed: only starting more work is taken away.
    expect(seen).toContain('"name":"phone_screen"');
    expect(seen).toContain('"name":"get_phone"');
  });

  test("S3b a turn of the user's own keeps every tool", async () => {
    const { core, route } = faux();
    let seen = "";
    core.setResponses([(ctx: unknown) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("好"); }]);
    await chatPi({} as never, { ...base, wake: null }, "chat", async () => ({ ok: true }), undefined, route);
    expect(seen).toContain('"name":"phone_task"');
    expect(seen).toContain('"name":"run_skill"');
  });

  test("S6 woken by a task that already told the user its result, the model may add nothing: no text comes back", async () => {
    const wake: ChatRequest = { ...base, messages: [...base.messages, { role: "loop", text: "1. 小咕噜 30.9万" }, { role: "user", text: NOTICE }], wake: { last: false, depth: 1 } };
    for (const said of ["无需补充", "（无需补充）", "无需补充。"]) {
      const { core, route } = faux();
      core.setResponses([fauxAssistantMessage(said)]);
      const r = await chatPi({} as never, wake, "chat", async () => ({ ok: true }), undefined, route);
      expect(r.text).toBe("");
    }
    // Saying nothing at all is the same.
    const { core, route } = faux();
    core.setResponses([fauxAssistantMessage("")]);
    expect((await chatPi({} as never, wake, "chat", async () => ({ ok: true }), undefined, route)).text).toBe("");
  });

  test("S6b a wake turn that has something to say still says it, and one that changed something says what", async () => {
    const wake: ChatRequest = { ...base, messages: [...base.messages, { role: "user", text: NOTICE }], wake: { last: false, depth: 1 } };
    const a = faux();
    a.core.setResponses([fauxAssistantMessage("第一名 30.9 万点赞，比你们平时高很多，要不要再看看第二名？")]);
    expect((await chatPi({} as never, wake, "chat", async () => ({ ok: true }), undefined, a.route)).text).toContain("要不要再看看");
    const b = faux();
    b.core.setResponses([
      fauxAssistantMessage([fauxToolCall("add_memory", { account: "a1", kind: "pattern", text: "猫咪视频点赞普遍 3 万以上" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("无需补充"),
    ]);
    const host = async () => ({ ok: true, change: { label: "记下一条经验", kind: "memory", undo: {} } });
    expect((await chatPi({} as never, wake, "chat", host as never, undefined, b.route)).text).toMatch(/^改好了：记下一条经验/);
  });

  test("S6c the user's own turn is never left without an answer, even when the model says nothing or 「无需补充」", async () => {
    for (const said of ["", "无需补充"]) {
      const { core, route } = faux();
      core.setResponses([fauxAssistantMessage(said)]);
      const r = await chatPi({} as never, { ...base, wake: null }, "chat", async () => ({ ok: true }), undefined, route);
      expect(r.text.trim()).not.toBe("");
    }
  });
});
