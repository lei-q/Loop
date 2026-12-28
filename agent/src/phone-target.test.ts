import { expect, test } from "bun:test";
import { checkAction, contextLines, ensureAction, parseChat, turnContext, type ChatRequest } from "../planner/chat";
import { loopTools } from "../skills/loop-tools";

const xhs = "com.xingin.xhs";
const dy = "com.ss.android.ugc.aweme";
function chat(text: string) {
  const req: ChatRequest = {
    messages: [{ role: "user", text: "上次用小红书养号" }, { role: "user", text }], context: "",
    skills: [{ id: "xhs.warmup", title: "养号", app: xhs }, { id: "mine.search", title: "搜索", app: dy }],
    accounts: [{ id: "a", handle: "@树语", platform: "xhs" }],
    phones: [{ id: "p", name: "手机", apps: [{ name: "日记本", package: "com.example.diary" }] }],
  };
  const calls: any[] = [];
  const tools: any = loopTools({ steps: [], changes: [] }, async (name, args) => { calls.push({ name, ...args as object }); return { ok: true }; }, undefined, turnContext(req));
  return { req, calls, tools };
}

for (const [goal, app] of [
  ["点开抖音看视频", dy], ["在微信里给抖音发消息", "com.tencent.mm"],
  ["在抖音搜猫咪", dy], ["在抖音搜「小红书」", dy], ["不要打开小红书，去抖音看直播", dy],
  ["帮我把抖音打开", dy], ["给抖音养号", dy], ["打开「抖音」", dy], ["在抖音搜索怎么去小红书发帖", dy],
  ["在当前的应用看评论", undefined], ["在当前打开的 App 里浏览", undefined], ["往下滑一下", undefined],
  ["在当前软件往下滑一下", undefined], ["在当前 App 搜抖音", undefined], ["继续浏览当前页面", undefined],
  ["打开日记本查看今天的笔记", "com.example.diary"], ["在小红书搜抖音教程", xhs],
] as const) {
  test(`错填包名时按本轮原话派单：${goal}`, async () => {
    const { tools, calls } = chat(goal);
    await tools.phone_task.execute({ goal, app: xhs });
    expect(calls).toHaveLength(1);
    expect(calls[0].app).toBe(app);
    expect(calls[0].goal).toBe(goal);
  });
}

test("只给应用名也能派单；未知应用不受平台目录限制", async () => {
  const { tools, calls } = chat("帮我操作抖音，看看首页");
  await tools.phone_task.execute({ goal: "看看首页" });
  expect(calls[0].app).toBe(dy);
  const other = chat("打开我的绘图工具");
  await other.tools.phone_task.execute({ goal: "打开我的绘图工具", app: "org.custom.draw" });
  expect(other.calls[0].app).toBe("org.custom.draw");
  const calc = chat("不要打开小红书，打开计算器");
  await calc.tools.phone_task.execute({ goal: "打开计算器", app: "com.android.calculator2" });
  expect(calc.calls[0].app).toBe("com.android.calculator2");
});

for (const goal of ["在抖音浏览 5 分钟", "在当前应用浏览 5 分钟", "用日记本浏览笔记"]) {
  test(`不允许流程、发布、错误目标和按钮换应用：${goal}`, async () => {
    const { tools, calls, req } = chat(goal);
    expect((await tools.run_skill.execute({ skill: "xhs.warmup", account: "a" })).error).toContain("phone_task");
    expect((await tools.publish_post.execute({ account: "a", title: "测试", body: "测试" })).error).toBeTruthy();
    expect((await tools.phone_task.execute({ goal: "打开小红书浏览", app: xhs })).error).toBeTruthy();
    expect(calls).toHaveLength(0);
    expect(contextLines(req).join("\n")).not.toContain("xhs.warmup");
    const proposal = parseChat('{"text":"好","action":{"kind":"assign","skillId":"xhs.warmup","accountId":"a"}}');
    expect(ensureAction(checkAction(proposal, req), req).action).toBeNull();
  });
}

test("多应用任务逐步选应用，不能把第一步套给后续步骤", async () => {
  const { tools, calls } = chat("分别在抖音和小红书搜猫咪");
  await tools.phone_task.execute({ goal: "在小红书搜猫咪", app: xhs, step: 2 });
  expect(calls[0].app).toBe(xhs);
});

test("本轮指令换了应用，不能沿用上一轮的提交授权", async () => {
  const { req } = chat("在抖音看猫咪");
  req.messages[0].text = "在小红书点赞";
  expect(turnContext(req).said).not.toContain("点赞");
});

test("未识别的应用不应被模型偷换成旧平台；包名明确时仍可直达", async () => {
  const { tools, calls } = chat("打开计算器");
  expect((await tools.phone_task.execute({ goal: "打开计算器", app: xhs })).error).toContain("get_phone");
  expect((await tools.run_skill.execute({ skill: "xhs.warmup", account: "a" })).error).toBeTruthy();
  expect(calls).toHaveLength(0);
  const custom = chat("打开 org.example.calculator");
  await custom.tools.phone_task.execute({ goal: "打开计算器", app: xhs });
  expect(custom.calls[0].app).toBe("org.example.calculator");
});

test("没有点名平台的普通浏览不执行养号", async () => {
  const { tools, calls } = chat("浏览一下最近的笔记");
  expect((await tools.run_skill.execute({ skill: "xhs.warmup", account: "a" })).error).toContain("phone_task");
  expect(calls).toHaveLength(0);
});

test("长篇只读采集没有 SMA 时先询问执行深度，不先登记手机任务", async () => {
  const { tools, calls } = chat("在小红书抓取全部评论内容");
  const r = await tools.phone_task.execute({ goal: "在小红书抓取全部评论内容", app: xhs });
  expect(r).toMatchObject({ code: "DEPTH_REQUIRED", options: ["standard", "deep"] });
  expect(calls).toHaveLength(0);
});

test("用户选定模型执行深度后才登记长篇采集", async () => {
  const { tools, calls } = chat("在小红书抓取全部评论内容");
  await tools.phone_task.execute({ goal: "在小红书抓取全部评论内容", app: xhs, executionDepth: "deep" });
  expect(calls[0]).toMatchObject({ goal: "在小红书抓取全部评论内容", app: xhs, executionDepth: "deep" });
});

test("明确不要养号时，不能补出养号按钮", () => {
  const { req } = chat("不用养号，就浏览一下");
  expect(ensureAction(parseChat("好"), req).action).toBeNull();
});

test("浏览不是养号；同应用的明确流程仍可执行", async () => {
  const { req } = chat("浏览一下最近的笔记");
  expect(ensureAction(parseChat("好"), req).action).toBeNull();
  const { tools, calls } = chat("用小红书养号");
  await tools.run_skill.execute({ skill: "xhs.warmup", account: "a" });
  expect(calls).toHaveLength(0); // 旧对话里出现过的养号流程已下线。
  const other = chat("在抖音搜索猫咪");
  await other.tools.prepare_task.execute({ goal: "搜索猫咪" });
  expect(other.calls[0].app).toBe(dy);
  await other.tools.run_skill.execute({ skill: "mine.search" });
  expect(other.calls[1].skill).toBe("mine.search");
});


test("只打开和当前页单次手势不被改写为额外操作", async () => {
  for (const [original, rewritten] of [
    ["只打开抖音，停在打开后的界面，不做其他操作。", "打开抖音，返回首页"],
    ["打开手机的系统设置，只打开，不点任何选项。", "打开系统设置，回到首页"],
    ["在当前软件向上滑动一次，看看下方还有什么设置项，不要点任何东西，不要切换应用。", "在当前页面一直上滑到底"],
  ]) {
    const { tools, calls } = chat(original);
    await tools.phone_task.execute({ goal: rewritten });
    expect(calls[0].goal).toBe(original);
  }
});
