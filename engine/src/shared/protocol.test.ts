import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MESSAGES, message, validate, type MessageSchema } from "./protocol.ts";

/**
 * 协议 schema 双向校验（契约 §7 M0、P2-0）。
 * 两个方向都要能校验：宿主发的请求、引擎发的请求与事件；宿主可能的拒绝也要认得出来。
 */

/** 每条消息一份最小合法样本：schema 只有能校验真实消息才有意义。 */
const VALID: Record<string, unknown> = {
  "engine.hello": {
    protocolVersion: "1",
    hostVersion: "0.9.0",
    deviceIds: ["172.25.58.1:5555"],
    primitiveManifest: ["act.tap", "act.input"],
    safetyFloor: { commitWords: ["发送", "发布"], humanOnlyKinds: ["otp"], taintedPolicy: true },
    modelRoutes: { roles: {} },
    dataDir: "/tmp/loop",
  },
  "run.start": {
    runId: "task-1",
    deviceId: "172.25.58.1:5555",
    scope: { kind: "account", account_id: "xhs-test" },
    taskText: "看设置",
    readOnly: false,
    origin: "chat",
    budget: { maxSteps: 20, maxCostCny: 50, maxMinutes: 10 },
  },
  "run.stop": { runId: "task-1", reason: "user" },
  "android.plan": { app: "com.demo.app", activity: ".Main", treeXml: "<hierarchy/>", screen: { width: 1080, height: 1920 }, operation: "scroll", direction: "up", bounds: [0, 0, 1080, 1920] },
  "android.plan.reply": { action: { kind: "swipe" } },
  "run.resume": { runId: "task-1" },
  "pending.confirm": { pendingActionId: "pa-1", editedText: "改过的内容" },
  "pending.reject": { pendingActionId: "pa-1" },
  "assistance.answer": { runId: "task-1", requestId: "task-1:1", answer: "skip" },
  "knowledge.revalidation_queue": { limit: 3, staleDays: 7, skillTrials: true },
  "knowledge.inventory": { app: "com.demo.app", version: "1.0", locale: "zh-CN" },
  "knowledge.demonstrateSearch": { exploration: true, app: "com.xingin.xhs", version: "9.49.0", locale: "zh-CN",
    from: { activity: ".Home", treeXml: "<hierarchy/>" }, to: { activity: ".Search", treeXml: "<hierarchy/>" } },
  "knowledge.demonstrateSearch.reply": { id: "fix.demo.0123456789ab" },
  "knowledge.inventory.reply": { app: "com.demo.app", version: "1.0", pages: 0, paths: 0, profiles: 0,
    templates: 0, covered: 0, attempts: 0, independent: 0, skills: [] },
  "skills.curator": { dryRun: false, merge: false },
  "evolution.research": { limit: 3, dryRun: false },
  "memory.reflectPending": {account:"fake",durable:true,ack:"receipt"},
  "memory.reflectPending.reply": { calls:[{kind:"reflection",runId:"r",model:"learner",cost:0.01,input:100,output:10,ms:30,ok:true,receiptId:"receipt",attempts:1,incompleteUsage:false}] },
  "evolution.cycle": { dryRun: false, rebuild: false, maxRuns: 50 },
  "evolution.cycle.reply": { report: { cycleId: "cyc-1", processed: 0 } },
  "feedback.evolution": { packageId: "pkg-0123456789abcdef0123", createdAt: "2026-12-17T02:00:00.000Z", schema: 1, package: { schema: 1 } },
  "feedback.sync": { mode:"aggregate",sinceMs:1,port:18787 },
  "feedback.diagnostic": { op:"list", app:"com.example",origin:"https://example.invalid" },
  "feedback.diagnostic.reply": { recent:[] },
  "feedback.eraseRequest": { origin: "https://example.invalid", throughMs: 123 },
  "feedback.eraseRequest.reply": { request: null },
  "feedback.sync.reply": { report:{ran:false} },
  "feedback.http": {path:"/v1/evolution/ingest",body:"{}",at:"123",keyId:"inst-1",signature:"sig"},
  "feedback.http.result": {ok:false},
  "feedback.evolution.result": { accepted: true },
  "engine.hello.reply": { kernelVersion: "0.1.0", capabilities: ["shadow", "resume"], schemaVersion: 1 },
  "device.observe": { deviceId: "172.25.58.1:5555", mode: "both", settleMs: 800 },
  "device.observe.result": {
    at: "2026-12-11T10:00:00.000Z",
    package: "com.xingin.xhs",
    activity: "A.Main",
    treeXml: "<hierarchy/>",
    treeError: null,
    pngB64: null,
    screenError: "screencap 失败",
    screen: { width: 1440, height: 2560 },
    timings: { screencapMs: 10, dumpMs: 20, foregroundMs: 5, totalMs: 35 },
  },
  "device.prepareTap": { deviceId: "fixture", runId: "task-1", action: { kind: "tap", target: { bounds: [1,2,3,4] } } },
  "device.prepareTap.result": { prepared: false },
  "device.act": { deviceId: "172.25.58.1:5555", runId: "task-1", actionId: "e12", action: { kind: "tap", x: 100, y: 200 } },
  "device.waitUntil": { deviceId: "fake", runId: "r1", timeoutMs: 3000, condition: { kind: "text", value: "加载中", gone: true } },
  "device.waitUntil.result": { status: "matched", ms: 120, polls: 2 },
  "device.act.result": { ok: false, blocked: { reason: "commit_denied", word: "发送" } },
  "assistance.request": {
    runId: "task-1", requestId: "task-1:1",
    kind: "clarify",
    what: "用哪个账号操作",
    why: "任务里没写账号，两个都能做",
    completionCondition: "回答账号名",
    timeoutS: 120,
    notifyTargets: ["user"],
  },
  "knowledge.revalidation_queue.reply": {
    jobs: [{ playbookId: "pb-1", taskText: "在小红书搜索“测试”", app: "com.xingin.xhs", reasons: ["stale"], daysSinceSuccess: 9 },
      { playbookId: "pb-local", trialSkillId: "cloud.flow.0123456789ab", taskText: "复验导航", app: "com.example.demo", reasons: ["skill_trial"], daysSinceSuccess: null }],
  },
  "skills.curator.reply": { report: { at: 1, dryRun: false, ran: true, transitions: [], skills: 0 } },
  "evolution.research.reply": { report: { at: 1, dryRun: false, ran: true, processed: 0, failed: 0, remaining: 0, results: [] } },
  "run.event": { runId: "task-1", event: { type: "ActionExecuted", payload: { ok: true } } },
  "run.finished": {
    runId: "task-1",
    outcome: "success",
    result: "已进入设置页",
    selfReported: "success",
    pendingContent: "评论预览",
    lastSeen: ["设置", "通用设置"],
    steps: 12,
    cost: 0.02,
    prelimFailureTag: null,
  },
};

describe("协议 schema：每条消息都有可校验的样本", () => {
  test("投屏帧必须提供时点和图树偏差，控制写入可单独计量", () => {
    const frame = VALID["device.observe.result"] as object;
    assert.ok(validate(message("device.observe.result")!, { ...frame, windowId: 42 }).ok);
    assert.equal(validate(message("device.observe.result")!, { ...frame, windowId: "42" }).ok, false);
    assert.ok(validate(message("device.observe.result")!, { ...frame, stream: { frameAtMs: 42, skewMs: 6 } }).ok);
    assert.equal(validate(message("device.observe.result")!, { ...frame, stream: { frameAtMs: 42 } }).ok, false);
    assert.ok(validate(message("device.act.result")!, { ok: true, via: "scrcpy", ms: 20, firstChangeMs: 140 }).ok);
    assert.equal(validate(message("device.act.result")!, { ok: true, firstChangeMs: "old" }).ok, false);
    assert.ok(validate(message("device.act.result")!, { ok: true, control: { queueMs: 3, writeMs: 240 } }).ok);
    assert.equal(validate(message("device.act.result")!, { ok: true, control: { queueMs: 3 } }).ok, false);
    const tap = { ...VALID["device.act"] as object, action: { kind: "tap", searchSubmit: true } };
    assert.ok(validate(message("device.act")!, tap).ok);
    assert.equal(validate(message("device.act")!, { ...tap, action: { kind: "tap", searchSubmit: 1 } }).ok, false);
  });
  test("条件等待只能在命中时附上完整的观察", () => {
    const response = message("device.waitUntil.result")!;
    const matched = { ...VALID["device.waitUntil.result"] as object, observation: VALID["device.observe.result"] };
    assert.ok(validate(response, matched).ok);
    assert.equal(validate(response, { ...matched, status: "timeout" }).ok, false);
    assert.equal(validate(response, { ...matched, observation: { treeXml: "<hierarchy/>" } }).ok, false);
  });
  test("派发时点和检查耗时兼容旧回执", () => {
    const response = message("device.act.result")!;
    assert.ok(validate(response, { ok: true, ms: 12 }).ok);
    assert.ok(validate(response, { ok: true, dispatchAtMs: 900, preflightMs: 65 }).ok);
    assert.equal(validate(response, { ok: true, preflightMs: "65" }).ok, false);
  });
  test("同帧定位要求明确条件、合法边界，不能混用坐标", () => {
    const tap = (locator: unknown, extra = {}) => validate(message("device.act")!, {
      ...VALID["device.act"] as object,
      action: { kind: "longPress", target: { locator, bounds: [0, 0, 50, 50] }, ...extra },
    }).ok;
    assert.ok(tap({ text: "选项", resource_id: "app:id/more" }));
    for (const invalid of [null, {}, { text: " " }, { text: [] }, { xpath: "*" }]) assert.equal(tap(invalid), false);
    assert.equal(tap({ text: "选项" }, { x: 12, y: 5 }), false);
  });
  test("抖音分类仅允许受控标签，导航和点击协议一致", () => {
    for (const category of ["视频", "综合", "直播", "用户", "发布"]) {
      const tab = { category, keyword: "狗狗" };
      const request = { ...(VALID["android.plan"] as object), operation: "category", ...tab };
      const act = { ...(VALID["device.act"] as object), action: { kind: "tap", searchTab: tab } };
      assert.equal(validate(message("android.plan")!, request).ok, category !== "发布");
      assert.equal(validate(message("device.act")!, act).ok, category !== "发布");
    }
  });
  test("仅接收更新独立于两档贡献模式", () => {
    assert.equal(validate(message("feedback.sync")!, { mode: "receive", sinceMs: 42, port: 18787 }).ok, true);
    assert.equal(validate(message("feedback.sync")!, { mode: "anything", sinceMs: 42, port: 18787 }).ok, false);
  });
  test("协议的每个方法都与一条合法样本对应", () => {
    assert.equal(MESSAGES.length, Object.keys(VALID).length);
    for (const m of MESSAGES) {
      const sample = VALID[m.name];
      assert.ok(sample !== undefined, `缺少样本：${m.name}`);
      const r = validate(m, sample);
      assert.deepEqual(r, { ok: true }, `${m.name}: ${r.ok ? "" : r.errors.join("；")}`);
    }
  });
});

describe("协议 schema：拒绝不合规的消息", () => {
  test("等待条件明确指定匹配方式，限制等待预算", () => {
    const base = VALID["device.waitUntil"] as Record<string, unknown>;
    for (const invalid of [{ timeoutMs: 10001 }, { timeoutMs: 0 }, { condition: { kind: "text" } },
      { condition: { kind: "stable", gone: true } }, { condition: { kind: "id", value: "" } }]) {
      assert.equal(validate(message("device.waitUntil")!, { ...base, ...invalid }).ok, false);
    }
  });
  const failing = (name: string, value: unknown): string[] => {
    const schema = message(name) as MessageSchema;
    const r = validate(schema, value);
    assert.equal(r.ok, false, `${name} 本该被拒`);
    return r.ok ? [] : r.errors;
  };

  test("缺必填字段：指出是哪个字段", () => {
    const errors = failing("run.start", { runId: "task-1", deviceId: "d", scope: { kind: "account" }, allow: [], origin: "chat", budget: {} });
    assert.ok(errors.some((e) => e.startsWith("taskText: 缺少必填字段")), errors.join("；"));
  });

  test("握手作用域和预算进度可选，错误类型拒绝", () => {
    const hello = VALID["engine.hello"] as object;
    const finished = VALID["run.finished"] as object;
    assert.ok(validate(message("engine.hello")!,{...hello,scope:{kind:"account",account_id:"a"}}).ok);
    assert.ok(validate(message("run.finished")!,{...finished,progress:"待核实"}).ok);
    failing("engine.hello",{...hello,scope:{kind:"global"}});
    failing("run.finished",{...finished,progress:true});
    failing("memory.reflectPending",{account:"a",ack:true});
  });

  test("目标包名可省略，提供时必须是字符串", () => {
    const start = VALID["run.start"] as object;
    assert.deepEqual(validate(message("run.start")!, { ...start, errandId: "err-123" }), { ok: true });
    assert.ok(failing("run.start", { ...start, errandId: 123 }).some(e => e.startsWith("errandId:")));
    assert.deepEqual(validate(message("run.start")!, { ...start, targetApp: "com.example.diary" }), { ok: true });
    assert.ok(failing("run.start", { ...start, targetApp: 123 }).some(e => e.startsWith("targetApp:")));
  });

  test("枚举越界：拒绝并说明允许值", () => {
    const errors = failing("run.start", { ...(VALID["run.start"] as object), origin: "telepathy" });
    assert.ok(errors.some((e) => /origin: 取值不在允许范围/.test(e)), errors.join("；"));
  });

  test("类型不对：设备动作必须是对象", () => {
    const errors = failing("device.act", { deviceId: "d", runId: "r", actionId: "a", action: "tap" });
    assert.ok(errors.some((e) => /action: 应为对象/.test(e)), errors.join("；"));
  });

  test("设备动作结果未确认时不得重发", () => {
    assert.deepEqual(validate(message("device.act.result")!, { ok:false, outcomeUnknown:true, error:"输入结果未确认" }), {ok:true});
    assert.ok(failing("device.act.result", { ok:false, outcomeUnknown:"yes" }).length);
  });

  test("blocked 与 error 同时出现：拒绝（一个是被底线拦下，一个是设备故障）", () => {
    const errors = failing("device.act.result", { ok: false, error: "adb 断开", blocked: { reason: "takeover" } });
    assert.ok(errors.some((e) => /不能同时出现/.test(e)), errors.join("；"));
  });

  test("业务澄清（D3）：三种协助类型都认得；clarify 不给完成条件就拒", () => {
    for (const kind of ["security", "knowledge", "clarify"]) {
      assert.deepEqual(validate(message("assistance.request")!, { ...(VALID["assistance.request"] as object), kind }), { ok: true }, kind);
    }
    const errors = failing("assistance.request", { ...(VALID["assistance.request"] as object), completionCondition: "  " });
    assert.ok(errors.some((e) => /clarify 必须有完成条件/.test(e)), errors.join("；"));
  });

  test("宿主底线的四种拒绝原因都认得", () => {
    for (const reason of ["commit_denied", "takeover", "human_only", "tainted"]) {
      assert.deepEqual(validate(message("device.act.result")!, { ok: false, blocked: { reason } }), { ok: true }, reason);
    }
  });
});

describe("协议 schema：前向兼容", () => {
  test("未知字段一律忽略，不报错", () => {
    const withExtras = { ...(VALID["run.start"] as object), futureField: { a: 1 }, another: [1, 2] };
    assert.deepEqual(validate(message("run.start")!, withExtras), { ok: true });
  });

  test("未知事件类型也能过（事件是投影，宿主应忽略不认识的部分）", () => {
    assert.deepEqual(validate(message("run.event")!, { runId: "r", event: { type: "SomethingNew" } }), { ok: true });
  });
});
