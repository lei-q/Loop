import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { signConstitution, type SignedConstitutionOptions } from "../../src/governance/constitution.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { PassThrough } from "node:stream";
import type { Planner } from "../../src/execution/loop.ts";
import { assertMessage, PROTOCOL_VERSION, validate, message } from "../../src/shared/protocol.ts";
import { RPC_ERRORS, RpcEndpoint, RpcError } from "../../src/shared/rpc.ts";
import { readScopeStream, TrajectoryWriter } from "../../src/trajectory/writer.ts";
import type { Scope } from "../../src/trajectory/events.ts";
import { FakeBackend, HostFloor, type DeviceBackend } from "./backend.ts";
import { ProcessedLedger } from "../../src/evolution/evolver.ts";
import { KnowledgeStore } from "../../src/knowledge/store.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { SkillManager } from "../../src/skills/manager.ts";
import { Engine, failureText, RpcHumanChannel } from "./engine.ts";

/**
 * 假宿主 × 引擎（契约 §1–§3）：真消息、真循环、假设备。
 * 这里验证的不是「任务能不能做对」，而是协议层成立：
 * 握手 → 运行 → 事件顺序 → 结束，动作请求的 actionId 能对上轨迹，
 * 宿主底线拒绝后引擎不原样重试。
 */

/** 手写一个规划方：先点「设置」，看到下一屏就自报完成；被守卫拦下就放弃。 */
function scriptedPlanner(): Planner {
  return {
    async next(view) {
      if (view.observation.texts.includes("账号与安全")) {
        return { kind: "claim_done", evidence: "看到了账号与安全" };
      }
      // 被拦下说明这条路过不去；再点一次是同一件事，交给循环收尾
      if (view.lastDecision?.verdict === "block") return { kind: "give_up", reason: "目标被守卫拦截" };
      return {
        kind: "act",
        action: {
          primitive: "act.tap",
          channel: "L1",
          args: {},
          target: { text: "设置", bounds: [100, 200, 500, 300] },
          targetKey: "设置",
          inverse: null,
        },
      };
    },
  };
}

/** 第一次就要人处理安全关口，人处理完后自报完成。 */
function assistancePlanner(): Planner {
  let asked = false;
  return {
    async next() {
      if (!asked) {
        asked = true;
        return {
          kind: "request_assistance",
          request: {
            kind: "security",
            what: "手机上出现了验证码",
            why: "验证码只能由人输入",
            completionCondition: "填完验证码并回到原页面",
            timeoutMs: 2000,
            done: () => false,
          },
        };
      }
      return { kind: "claim_done", evidence: "人已处理关口" };
    },
  };
}

const MODEL_ROUTES = {
  consent: { screenshots: false, uiTree: false, acknowledgedAt: "2026-12-11" },
  endpoints: { local: { baseUrl: "http://127.0.0.1:9", apiKey: "test" } },
  roles: { default: { endpoint: "local", model: "test-model" } },
};

interface HarnessOptions {
  treeFrames?: boolean;
  deferred?: boolean;
  scope?: Scope;
  longPress?: boolean;
  waitUntil?: (params: unknown) => unknown;
  dataDir?: string;
  useModel?: boolean;
  modelRoutes?: Record<string, unknown>;
  constitution?: SignedConstitutionOptions;
  floor?: HostFloor;
  planner?: Planner;
  /** 宿主是否替人答协助请求（模拟用户处理完关口）。 */
  assist?: boolean;
  /** 设备后端；不给就用默认的两屏假设备。 */
  backend?: DeviceBackend;
  /** 让宿主在每个动作结果里带回这些说明，验证 notes 能到轨迹（真机上的自动切输入法、清空回退就这么来的）。 */
  actNotes?: string[];
}

async function runOnce(opts: HarnessOptions = {}) {
  const conn = await connect(opts);
  const runId = "run-test-1";
  const start = {
    runId,
    deviceId: "fake-device",
    scope: { kind: "account" as const, account_id: "fake" },
    taskText: "打开设置",
    allow: [],
    origin: "shadow" as const,
    budget: { maxSteps: 6 },
  };
  assertMessage("run.start", start);
  await conn.host.request("run.start", start);
  const fin = await conn.nextFinished();
  return { reply: conn.reply, events: conn.events, fin, actRequests: conn.actRequests, assistanceRequests: conn.assistanceRequests, device: conn.device, dataDir: conn.dataDir };
}

interface Conn {
  host: RpcEndpoint;
  device: DeviceBackend;
  events: { type: string; event_id: string; payload: Record<string, unknown> }[];
  actRequests: { actionId: string; action: { kind: string } }[];
  assistanceRequests: Record<string, unknown>[];
  dataDir: string;
  reply: Record<string, unknown>;
  /** 等下一次 run.finished（续跑、提交各自会单独结束）。 */
  nextFinished(): Promise<Record<string, unknown>>;
}

/** 只搭连接与握手，不启动运行：续跑、待确认这些测试要自己决定什么时候发什么。 */
async function connect(opts: HarnessOptions = {}): Promise<Conn> {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "loop-host-"));
  const engineToHost = new PassThrough();
  const hostToEngine = new PassThrough();
  const engineEndpoint = new RpcEndpoint(hostToEngine, engineToHost, { timeoutMs: 5000 });
  new Engine(engineEndpoint, {
    plannerFactory: () => opts.useModel ? null : opts.planner ?? scriptedPlanner(),
    rpcTimeoutMs: 5000,
    constitution: opts.constitution,
    // 测试里不请人示范：默认行为会在重试用尽后等 30 分钟
    knowledgeHelp: false,
  });
  const host = new RpcEndpoint(engineToHost, hostToEngine, { timeoutMs: 5000 });

  const device = opts.backend ?? new FakeBackend({ floor: opts.floor });
  const actRequests: { actionId: string; action: { kind: string } }[] = [];
  const assistanceRequests: Record<string, unknown>[] = [];
  const events: { type: string; event_id: string; payload: Record<string, unknown> }[] = [];
  const finishedQueue: Record<string, unknown>[] = [];
  const waiters: ((r: Record<string, unknown>) => void)[] = [];

  host.on("device.observe", (raw) => device.observe((raw as { deviceId: string }).deviceId));
  if (opts.waitUntil) host.on("device.waitUntil", opts.waitUntil);
  host.on("device.act", async (raw) => {
    const r = raw as { deviceId: string; actionId: string; action: { kind: string } };
    actRequests.push({ actionId: r.actionId, action: r.action });
    const result = await device.act(r.deviceId, r.action);
    return opts.actNotes?.length ? { ...result, notes: opts.actNotes } : result;
  });
  host.on("assistance.request", async (raw) => {
    const r = raw as { runId: string };
    assistanceRequests.push(raw as Record<string, unknown>);
    if (opts.assist) {
      // 模拟用户处理完关口：稍后答复，让引擎真的经历一次等待
      setTimeout(() => {
        void host.request("assistance.answer", { runId: r.runId, requestId: (raw as { requestId: string }).requestId, answer: "done" });
      }, 20);
    }
    return { targets: ["test"] };
  });
  host.on("run.event", (raw) => {
    const r = raw as { event: { type: string; event_id: string; payload: Record<string, unknown> } };
    events.push(r.event);
  });
  host.on("run.finished", (r) => {
    const next = r as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(next);
    else finishedQueue.push(next);
  });

  const hello = {
    protocolVersion: PROTOCOL_VERSION,
    hostVersion: "test",
    deviceIds: ["fake-device"],
    ...(opts.scope ? {scope:opts.scope} : {}),
    primitiveManifest: ["act.tap", ...(opts.treeFrames ? ["device.treeFrame"] : []), ...(opts.deferred ? ["memory.reflectPending"] : []), ...(opts.waitUntil ? ["device.waitUntil"] : []), ...(opts.longPress ? ["act.longPress"] : [])],
    safetyFloor: { commitWords: [], humanOnlyKinds: [], taintedPolicy: true },
    modelRoutes: opts.modelRoutes ?? MODEL_ROUTES,
    dataDir,
  };
  assertMessage("engine.hello", hello);
  const reply = (await host.request("engine.hello", hello)) as Record<string, unknown>;

  return {
    host,
    device,
    events,
    actRequests,
    assistanceRequests,
    dataDir,
    reply,
    nextFinished: () =>
      new Promise((resolve) => {
        const queued = finishedQueue.shift();
        if (queued) resolve(queued);
        else waiters.push(resolve);
      }),
  };
}

describe("假宿主 × 引擎：握手与运行", () => {
  test("只读树无法推进搜索时先补同页图，再交给已授权视觉模型", async t => {
    const d = desktop(t);
    d.modelRoutes.consent.screenshots = true;
    const backend = new FakeBackend();
    let reads = 0;
    const conn = await connect({ useModel: true, treeFrames: true, modelRoutes: d.modelRoutes,
      backend: {
        async observe(id) {
          const o = await backend.observe(id);
          return { ...o, package: "com.xingin.xhs", activity: ".Unknown", pngB64: ++reads === 1 ? null : d.frame };
        },
        act: async () => { throw Error("不应派发动作"); },
      },
    });
    d.answers.push({ action: "fail", reason: "无法确认搜索框" });
    await conn.host.request("run.start", { runId: "vision-fallback", deviceId: "fake-device",
      scope: { kind: "account", account_id: "fake" }, taskText: "在小红书搜咖啡", targetApp: "com.xingin.xhs",
      origin: "chat", budget: { maxSteps: 1 } });
    const fin = await conn.nextFinished();
    assert.equal(fin.outcome, "fail");
    assert.ok(d.requests[0]?.includes(d.frame));
    assert.equal(conn.actRequests.length, 0);
  });
  test("单次手势离线执行，必须核对位移，失败也不重复下发", async () => {
    for (const mode of ["move", "static", "refresh"]) {
      let sent = false;
      const phone = new FakeBackend();
      const conn = await connect({ useModel: true, treeFrames: true, backend: {
        async observe(id) {
          const top = sent && mode === "move" ? 500 : 800;
          const prefix = sent && mode === "refresh" ? "刷新后" : "原始";
          const treeXml = '<hierarchy><node package="com.demo.app" bounds="[0,0][1080,2400]">' +
            '<node text="' + prefix + 'A" package="com.demo.app" bounds="[100,' + top + '][500,' + (top + 60) + ']"/>' +
            '<node text="' + prefix + 'B" package="com.demo.app" bounds="[100,1000][500,1100]"/></node></hierarchy>';
          return { ...await phone.observe(id), treeXml };
        },
        async act() { sent = true; return { ok: true, ms: 70 }; },
      } });
      await conn.host.request("run.start", { runId: "swipe-" + mode, deviceId: "fake-device",
        scope: { kind: "account", account_id: "fake" }, taskText: "向上滑一次", targetApp: "com.demo.app",
        origin: "chat", budget: { maxSteps: 1 } });
      const fin = await conn.nextFinished();
      assert.deepEqual(conn.actRequests.map(req => req.action.kind), ["swipe"], String(fin.result));
      assert.equal(fin.outcome, mode === "move" ? "success" : "partial", String(fin.result));
      assert.equal(conn.events.some(e => e.type === "ModelCalled"), false);
      assert.equal(conn.events.some(e => e.type === "SubgoalAccepted"), mode === "move");
    }
  });
  test("返回同名同布局页面时通过系统窗口切换核验", async t => {
    const phone = new FakeBackend();
    const conn = await connect({ useModel: true, treeFrames: true, backend: {
      async observe(id) {
        return { ...await phone.observe(id), windowId: phone.actions.length ? 41 : 42 };
      },
      act: (id, action) => phone.act(id, action),
    } });
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    await conn.host.request("run.start", { runId: "back-window", deviceId: "fake-device",
      scope: { kind: "account", account_id: "fake" }, taskText: "返回上一页", targetApp: "com.demo.app",
      origin: "chat", budget: { maxSteps: 1 } });
    assert.equal((await conn.nextFinished()).outcome, "success");
    assert.deepEqual(phone.actions.map(action => action.kind), ["back"]);
  });
  test("返回只收起输入框时保留未核实状态，只按一次并告知检查当前页", async t => {
    const phone = new FakeBackend();
    const conn = await connect({ useModel: true, treeFrames: true, backend: {
      async observe(id) {
        const treeXml = '<hierarchy><node package="com.demo.app" bounds="[0,0][1080,2400]">' +
          '<node class="android.widget.EditText" package="com.demo.app" focused="' + (phone.actions.length === 0) +
          '" bounds="[100,100][900,200]"/></node></hierarchy>';
        return { ...await phone.observe(id), treeXml };
      },
      act: (id, action) => phone.act(id, action),
    } });
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    await conn.host.request("run.start", { runId: "back-editor", deviceId: "fake-device",
      scope: { kind: "account", account_id: "fake" }, taskText: "返回上一页", targetApp: "com.demo.app",
      origin: "chat", budget: { maxSteps: 1 } });
    const fin = await conn.nextFinished();
    assert.equal(fin.outcome, "partial");
    assert.match(String(fin.result), /尚未确认回到上一页/);
    assert.deepEqual(phone.actions.map(action => action.kind), ["back"]);
    assert.equal(conn.events.some(e => e.type === "ModelCalled"), false);
  });
  test("条件命中随回执复用一次新树，保留动作前后耗时", async () => {
    const backend = new FakeBackend();
    const fallback = scriptedPlanner();
    let reads = 0;
    let waited = false;
    const { events, fin } = await runOnce({ treeFrames: true,
      backend: {
        observe(id) { reads++; return backend.observe(id); },
        async act(id, action) {
          return { ...await backend.act(id, action), preflightMs: 26, dispatchAtMs: 1001, control: { queueMs: 2, writeMs: 3 } };
        },
      },
      planner: { async next(view) {
        if (waited) return fallback.next(view);
        return { kind: "act", action: { primitive: "act.wait", channel: "L0", args: { condition: { kind: "text", value: "设置" } },
          target: null, targetKey: null, inverse: null } };
      } },
      async waitUntil(params) {
        waited = true;
        assert.equal((params as { returnFrame: boolean }).returnFrame, true);
        return { status: "matched", polls: 1, ms: 80, observation: await backend.observe("fake-device") };
      },
    });
    assert.equal(fin.outcome, "success");
    assert.equal(reads, 2);
    const receipt = events.filter(e => e.type === "ActionExecuted").at(-1)!.payload;
    assert.equal(receipt.dispatch_at_ms, 1001);
    assert.equal(receipt.preflight_ms, 26);
    assert.equal(receipt.queue_ms, 2);
    assert.equal(receipt.write_ms, 3);
    assert.equal((receipt.post_reads as {totalMs:number}[])[0]?.totalMs, 1);
  });
  test("条件等待只发一次只读请求，之后使用新观察", async () => {
    let calls = 0;
    const fallback = scriptedPlanner();
    const condition = { kind: "text", value: "设置" };
    const planner: Planner = { async next(view) {
      if (calls) return fallback.next(view);
      return { kind: "act", action: { primitive: "act.wait", channel: "L0", args: { condition, timeoutMs: 5000 },
        target: null, targetKey: null, inverse: null } };
    } };
    const { reply, events, actRequests, fin } = await runOnce({ planner, waitUntil(params) {
      calls++;
      assert.deepEqual(params, { condition, timeoutMs: 5000, deviceId: "fake-device", runId: "run-test-1" });
      return { status: "matched", polls: 3, ms: 520 };
    } });
    assert.equal(calls, 1);
    assert.ok((reply["capabilities"] as string[]).includes("device.waitUntil"));
    assert.equal(fin["outcome"], "success", String(fin["result"]));
    assert.deepEqual(actRequests.map((r) => r.action.kind), ["tap"]);
    assert.equal(events.find((e) => e.type === "ActionExecuted")?.payload["device_ms"], 520);
  });

  test("等待未授权设备时记录明确原因和下一步", async () => {
    let waited = false;
    const planner: Planner = { async next() {
      if (waited) return { kind: "give_up", reason: "等待设备授权" };
      waited = true;
      return { kind: "act", action: { primitive: "act.wait", channel: "L0", args: { condition: { kind: "stable" } },
        target: null, targetKey: null, inverse: null } };
    } };
    const { events, actRequests } = await runOnce({ planner, waitUntil: () => ({ status: "device_unauthorized", polls: 1, ms: 25 }) });
    const receipt = events.find(e => e.type === "ActionExecuted")?.payload;
    assert.equal(receipt?.error_code, "device_unauthorized");
    assert.match(String(receipt?.suggestion), /调试授权/);
    assert.equal(actRequests.length, 0);
  });

  test("运行准备阶段出错也会回报 run.finished，不让宿主只看到 EOF", async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), "loop-host-crash-"));
    // KnowledgeStore.open must fail before runTask starts. This used to become
    // an unhandled rejection because run.start launched run() without a catch.
    writeFileSync(join(dataDir, "knowledge"), "不是目录");
    const conn = await connect({ dataDir });
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const start = {
      runId: "run-prep-crash",
      deviceId: "fake-device",
      scope: { kind: "account" as const, account_id: "fake" },
      taskText: "打开设置",
      allow: [],
      origin: "shadow" as const,
      budget: { maxSteps: 2 },
    };
    await conn.host.request("run.start", start);
    const fin = await conn.nextFinished();
    assert.equal(fin["runId"], start.runId);
    assert.equal(fin["outcome"], "fail");
    assert.equal(fin["prelimFailureTag"], "engine_crash");
  });

  test("桌面设置只注入执行决策模型，不需要默认路由或外部文件", async (t) => {
    const conn = await connect({ modelRoutes: {
      consent: { screenshots: false, uiTree: true, acknowledgedAt: "2026-12-14T00:00:00Z" },
      endpoints: { main: { baseUrl: "https://example.invalid/v1", apiKey: "fixture" } },
      roles: { execution_decision: { endpoint: "main", model: "test-model", vision: false } },
    } });
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    assert.equal(conn.reply["schemaVersion"], 1);
  });

  test("影子评测保留告警与当次保护，搜索后出现已有关注状态不污染后续试次", async (t) => {
    const pkg = "com.ss.android.ugc.aweme";
    const frame = (status: string) => ({
      package: pkg, activity: ".SearchResultActivity",
      treeXml: '<hierarchy><node package="' + pkg + '" bounds="[0,0][1080,2400]">' +
        '<node text="搜索" clickable="true" bounds="[100,200][500,300]"/>' +
        '<node text="' + status + '" bounds="[400,900][800,1000]"/></node></hierarchy>',
    });
    const backend = new FakeBackend({ screens: [frame("搜索历史"), frame("已关注")] });
    const planner: Planner = { async next(view) {
      if (view.lastDecision?.verdict === "block") return { kind: "give_up", reason: "已拦截" };
      if (view.task.runId === "second" && view.lastExecution?.ok) return { kind: "claim_done", evidence: "已搜索" };
      return { kind: "act", action: { primitive: "act.tap", channel: "L1", args: {},
        target: { text: "搜索", bounds: [100, 200, 500, 300] }, targetKey: "搜索", inverse: null } };
    } };
    const conn = await connect({ backend, planner });
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    for (const runId of ["first", "second"]) {
      await conn.host.request("run.start", { runId, deviceId: "fake-device", scope: { kind: "account", account_id: "fake" },
        origin: "shadow", readOnly: true, taskText: "搜索账号", targetApp: pkg, budget: { maxSteps: 2 } });
      await conn.nextFinished();
      if (runId === "first") {
        assert.equal(conn.actRequests.length, 1);
        assert.ok(conn.events.some(e => e.type === "LeakDetected"));
        assert.ok(conn.events.some(e => e.type === "GuardDecided" && e.payload.verdict === "block"));
      }
    }
    assert.equal(conn.actRequests.length, 2);
    assert.equal(readScopeStream(join(conn.dataDir, "trajectory"), { kind: "user" }).events.length, 0);
  });

  test("握手后的同一次运行使用新签名规则，拦截发生在 device.act 前", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "loop-host-constitution-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "constitution.json");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publish = (text: string) => {
      const content = JSON.stringify({ version: 1, rules: [{ id: "c-live", origin: "constitution", app: null, category: "payment", match: { textEquals: [text] } }] });
      writeFileSync(file, content);
      writeFileSync(`${file}.sig`, signConstitution(content, privateKey.export({ type: "pkcs8", format: "pem" }).toString()));
    };
    publish("其他按钮");
    const planner = scriptedPlanner();
    const run = await runOnce({
      constitution: { file, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() },
      planner: { async next(view) {
        publish("设置");
        return planner.next(view);
      } },
    });
    t.after(() => rmSync(run.dataDir, { recursive: true, force: true }));
    assert.equal(run.actRequests.length, 0);
    assert.ok(run.events.some((e) => e.type === "GuardDecided" && e.payload["verdict"] === "block"
      && (e.payload["matched_rules"] as string[]).includes("c-live")));
  });

  test("外部导航只在已审核目标、同帧容器和空白搜索框中生成动作", async t => {
    const conn = await connect({});
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    const req = { app: "com.xingin.xhs", activity: ".Main", screen: { width: 1080, height: 2400 },
      treeXml: '<hierarchy><node package="com.xingin.xhs" scrollable="true" bounds="[0,0][1080,2400]"/></hierarchy>' };
    const plan = async (op: object) => (await conn.host.request("android.plan", { ...req, ...op }) as { action: Record<string, unknown> | null }).action;
    const scroll = { operation: "scroll", direction: "up", bounds: [0, 0, 1080, 2400] };
    assert.equal((await plan(scroll))?.kind, "swipe");
    assert.equal(await plan({ ...scroll, bounds: [1, 0, 1080, 2400] }), null);
    assert.equal((await plan({ operation: "search" }))?.kind, "navigate");
    assert.equal(await plan({ operation: "search", app: "other.app" }), null);
    const category = { operation: "category", activity: ".SearchResultActivity", keyword: "狗狗", category: "视频",
      app: "com.ss.android.ugc.aweme", treeXml: '<hierarchy><node package="com.ss.android.ugc.aweme" bounds="[0,0][1080,2400]">' +
        '<node class="android.widget.EditText" text="狗狗" bounds="[20,50][800,160]"/>' +
        '<node text="综合" selected="true" bounds="[40,200][160,260]"/><node text="视频" bounds="[230,200][320,260]"/>' +
        '<node text="视频" selected="true" bounds="[30,300][130,360]"/></node></hierarchy>' };
    assert.deepEqual(await plan(category), { kind: "tap", target: { text: "视频", bounds: [230,200,320,260] } });
    assert.equal(await plan({ ...category, keyword: "猫咪" }), null);
    assert.equal(await plan({ ...category, category: "综合" }), null);
    assert.equal(await plan({ ...category, activity: ".Chat" }), null);
    const input = { operation: "input", activity: ".GlobalSearchActivity", keyword: "测试",
      treeXml: '<hierarchy><node package="com.xingin.xhs" class="android.widget.EditText" focused="true" bounds="[0,0][1080,100]"/></hierarchy>' };
    assert.equal((await plan(input))?.kind, "text");
    assert.equal(await plan({ ...input, activity: ".Chat" }), null);
    assert.equal(await plan({ ...input, operation: "enter" }), null);
    const filled = { ...input, treeXml: input.treeXml.replace("focused=", 'text="测试" focused=') };
    assert.equal(await plan(filled), null);
    assert.equal((await plan({ ...filled, operation: "enter" }))?.kind, "key");
    assert.equal(conn.actRequests.length, 0);
  });

  test("握手应答符合契约，运行从 RunStarted 走到 RunFinished", async () => {
    const { reply, events, fin } = await runOnce();
    assert.equal(typeof reply["kernelVersion"], "string");
    assert.deepEqual(reply["capabilities"], ["shadow", "resume", "sandbox", "knowledge.inventory", "android.plan", "android.category", "knowledge.demonstrateSearch", "android.exploreSearch", "memory.reflectPending"]);
    assert.equal(events[0]?.type, "RunStarted");
    // ReuseRecorded 是回写结果，不属于运行轨迹；看轨迹最后一条是不是结束
    assert.equal(events.filter((e) => e.type !== "ReuseRecorded").at(-1)?.type, "RunFinished", "最后一条轨迹事件是结束");
    assert.equal(fin["outcome"], "success");
  });

  test("每个 run.event 都能被契约 schema 接受（事件是投影，不是自由文本）", async () => {
    const { events } = await runOnce();
    const schema = message("run.event")!;
    for (const event of events) {
      assert.deepEqual(validate(schema, { runId: "run-test-1", event }), { ok: true });
    }
  });

  test("动作请求带 actionId，且和轨迹里的事件 id 对得上", async () => {
    const { actRequests, events } = await runOnce();
    assert.ok(actRequests.length >= 1, "至少执行了一个动作");
    const ids = new Set(events.map((e) => e.event_id));
    for (const req of actRequests) {
      assert.ok(req.actionId.length > 0);
      assert.ok(ids.has(req.actionId), `actionId ${req.actionId} 在轨迹里找不到对应事件`);
    }
    assert.equal(new Set(actRequests.map((r) => r.actionId)).size, actRequests.length, "actionId 不重复");
  });
});

describe("假宿主 × 引擎：复验走同一入口（契约 §4.2、P2-6）", () => {
  test("origin=revalidation：按执行模式重放，运行记录里 trigger 是 revalidation", async () => {
    const conn = await connect();
    await conn.host.request("run.start", {
      runId: "run-reval-1",
      deviceId: "fake-device",
      scope: { kind: "account", account_id: "fake" },
      taskText: "打开设置",
      allow: [],
      origin: "revalidation",
      budget: { maxSteps: 6 },
    });
    const fin = await conn.nextFinished();
    assert.equal(fin["runId"], "run-reval-1");
    const started = conn.events.find((e) => e.type === "RunStarted");
    assert.ok(started);
    assert.equal(started.payload["mode"], "execution", "复验必须按执行模式跑");
    assert.equal(started.payload["trigger"], "revalidation");
  });
});

describe("假宿主 × 引擎：空闲复验队列（v1.2）", () => {
  test("宿主问队列：没有该重验的流程时给空列表，不编造任务", async () => {
    const conn = await connect();
    const reply = (await conn.host.request("knowledge.revalidation_queue", { limit: 3 })) as { jobs: unknown[] };
    assert.ok(Array.isArray(reply.jobs));
    assert.equal(reply.jobs.length, 0, "知识库是空的，队列也应该空");
  });
});

describe("假宿主 × 引擎：技能库整理（P3）", () => {
  test("skills.curator 的 dryRun 返回计划报告，空技能库也没有流转", async () => {
    const conn = await connect();
    const reply = (await conn.host.request("skills.curator", { dryRun: true })) as {
      report: { dryRun: boolean; ran: boolean; transitions: unknown[]; skills: number };
    };
    assert.equal(reply.report.dryRun, true);
    assert.equal(reply.report.ran, false);
    assert.deepEqual(reply.report.transitions, []);
    assert.equal(reply.report.skills, 0);
  });

  test("本地候选技能仅作提示，模型决定动作，不自动晋升", async (t) => {
    const d = desktop(t);
    const manager = SkillManager.open(join(d.dataDir, "skills"));
    const id = "fix.demo.ab12cd34";
    manager.apply([{ op: "create", id, content: {
      name: "固化流程：打开设置", description: "从首页进入设置", app: "com.demo.app",
      notes: "任务模板：打开设置\n来源流程：pb-1",
      steps: [{ primitive: "act.tap", target: { text: "设置" } }],
    } }], { now: Date.now(), actor: "agent" });
    d.answers.push(tap, done, pass);
    const { fin, events } = await d.run("skill-1");
    assert.equal(fin["outcome"], "success", String(fin["result"]));
    assert.equal(events.find(e => e.type === "ActionRequested")!.payload["via_skill"], null);
    assert.match(d.requests[0]!, /固化流程：打开设置/);
    assert.equal(SkillManager.open(join(d.dataDir, "skills")).usageOf(id)!.state, "candidate");
  });
});

describe("假宿主 × 引擎：失败研究（P4）", () => {
  const routesWithLearning = {
    consent: { screenshots: false, uiTree: false, acknowledgedAt: "2026-12-11" },
    endpoints: { local: { baseUrl: "http://127.0.0.1:9", apiKey: "test" } },
    roles: {
      execution_decision: { endpoint: "local", model: "test-model" },
      learning: { endpoint: "local", model: "test-model" },
    },
  };

  test("没配置 evolution/learning 角色：明确拒绝，不做研究", async () => {
    const conn = await connect();
    await assert.rejects(() => conn.host.request("evolution.research", { limit: 3, dryRun: true }), /没有配置 evolution 或 learning/);
  });

  test("缺少研究角色时，正式扫描只登记有效失败任务，重启可查", async () => {
    const conn = await connect();
    const dir = join(conn.dataDir, "trajectory", "user", "runs", "missing");
    mkdirSync(dir, { recursive: true });
    const events = [
      { type: "RunStarted", payload: { trigger: "daily_plan", origin: "job" } },
      { type: "RunFinished", payload: { outcome: "fail" } },
    ];
    writeFileSync(join(dir, "events.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n");
    const ledger = () => ProcessedLedger.open(join(conn.dataDir, "evolution", "research-processed.json"));
    for (const dryRun of [true, false]) {
      await assert.rejects(conn.host.request("evolution.research", { limit: 3, dryRun }), /没有配置 evolution 或 learning/);
      assert.equal(ledger().has("missing"), false);
      assert.equal(ledger().deferred("missing")?.kind, dryRun ? undefined : "research");
    }
  });

  test("dryRun 返回空报告；非 dryRun 首次只记时钟（first_seen）", async () => {
    const conn = await connect({ modelRoutes: routesWithLearning });
    const dry = (await conn.host.request("evolution.research", { limit: 3, dryRun: true })) as {
      report: { dryRun: boolean; ran: boolean; processed: number; remaining: number };
    };
    assert.equal(dry.report.dryRun, true);
    assert.equal(dry.report.ran, false);
    assert.equal(dry.report.processed, 0);
    assert.equal(dry.report.remaining, 0);
    const first = (await conn.host.request("evolution.research", { limit: 3, dryRun: false })) as {
      report: { ran: boolean; reason?: string };
    };
    assert.equal(first.report.ran, false);
    assert.equal(first.report.reason, "first_seen");
  });

  test("evolution.cycle：dryRun 返回空快照；非 dryRun 首次只记时钟（first_seen）", async () => {
    const conn = await connect({ modelRoutes: routesWithLearning });
    const dry = (await conn.host.request("evolution.cycle", { dryRun: true, maxRuns: 3 })) as {
      report: { dryRun: boolean; ran: boolean; processed: number; failureClusters: number };
    };
    assert.equal(dry.report.ran, false, "dryRun 的 ran 为 false");
    assert.equal(dry.report.processed, 0);
    assert.equal(dry.report.failureClusters, 0);
    const first = (await conn.host.request("evolution.cycle", { dryRun: false })) as {
      report: { ran: boolean; reason?: string };
    };
    assert.equal(first.report.ran, false);
    assert.equal(first.report.reason, "first_seen");
    const again = (await conn.host.request("evolution.cycle", { dryRun: false })) as {
      report: { ran: boolean; reason?: string };
    };
    assert.equal(again.report.reason, "not_due", "24 小时内不重复跑");
  });
});

describe("假宿主 × 引擎：执行说明（notes）", () => {
  test("宿主带回来的执行说明会写进轨迹（真机：清空改用了逐字删除）", async () => {
    const { events } = await runOnce({ actNotes: ["全选删除没有生效，已改用逐字删除"] });
    const withNotes = events.filter((e) => e.type === "ActionExecuted" && Array.isArray(e.payload["notes"]));
    assert.ok(withNotes.length >= 1, "动作说明要能到 ActionExecuted");
    assert.deepEqual(withNotes[0]!.payload["notes"], ["全选删除没有生效，已改用逐字删除"]);
  });
});

describe("假宿主 × 引擎：复用回写", () => {
  test("运行结束会发出回写结果：没命中流程也如实说明", async () => {
    const { events } = await runOnce();
    const recorded = events.find((e) => e.type === "ReuseRecorded") as unknown as
      | { recorded: unknown; reason: string }
      | undefined;
    assert.ok(recorded, "每次运行结束都要有回写结果");
    assert.equal(recorded.recorded, false);
    assert.match(String(recorded.reason), /没有命中流程|不是执行模式/);
  });
});

describe("假宿主 × 引擎：人工通道（assistance）", () => {
  test("拒绝空闲、跨问题、重复或非结构化的答复", async () => {
    const endpoint = { request: async () => ({targets:["test"]}) } as unknown as RpcEndpoint;
    const channel = new RpcHumanChannel(endpoint, "r");
    const req = {runId:"r",kind:"clarify" as const,what:"是否继续？",why:"",completionCondition:"用户明确回答"};
    assert.equal(channel.answer("done","r:1"),false);
    await channel.notify(req);
    assert.equal(channel.answer("不需要","r:1"),false);
    assert.equal(channel.answer("done","r:0"),false);
    assert.equal(channel.answer("skip","r:1"),true);
    assert.equal(channel.answer("done","r:1"),false);
    assert.equal((await channel.wait(async()=>false,1000)).outcome,"skipped");
    await channel.notify({...req,kind:"security"});
    assert.equal(channel.answer("done","r:1"),false);
    assert.equal(channel.answer("skip","r:2"),false);
    assert.equal(channel.answer("cancel","r:2"),true);
    assert.equal((await channel.wait(async()=>false,1000)).outcome,"cancelled");
  });

  test("引擎发起协助请求，宿主答复后人处理的结果被采纳", async () => {
    const { events, fin, assistanceRequests } = await runOnce({ planner: assistancePlanner(), assist: true });
    assert.equal(assistanceRequests.length, 1, "只发一次协助请求");
    const req = assistanceRequests[0]!;
    assert.equal(req["kind"], "security");
    assert.equal(req["timeoutS"], 2);
    assert.equal(typeof req["completionCondition"], "string");
    assert.ok(events.some((e) => e.type === "AssistanceRequested"));
    assert.ok(events.some((e) => e.type === "AssistanceResolved"), "答复后要落下解决事件");
    assert.equal(fin["outcome"], "success");
  });

  test("宿主不答复：按超时收尾，不假装完成", async () => {
    const { fin } = await runOnce({ planner: assistancePlanner(), assist: false });
    assert.notEqual(fin["outcome"], "success");
  });
});

/** 一键到提交点：假设备上有一个「发布」按钮，规划方点它，守卫把它转成待确认动作。 */
async function publishFlow(origin = "shadow"): Promise<Conn & { pendingActionId: string }> {
  // 发布页：一个已填好的正文输入框 + 一个「发布」按钮；提交前引擎会核对输入框内容
  const publishXml = `<hierarchy rotation="0"><node index="0" class="android.widget.FrameLayout" package="com.demo.app" text="" resource-id="" clickable="false" enabled="true" focused="false" bounds="[0,0][1080,2400]"><node index="1" class="android.widget.EditText" package="com.demo.app" text="正文内容" resource-id="com.demo.app:id/body" clickable="true" enabled="true" focused="true" bounds="[40,200,1040,380]" /><node index="2" class="android.widget.TextView" package="com.demo.app" text="发布" resource-id="com.demo.app:id/publish" clickable="true" enabled="true" focused="false" bounds="[100,400][300,480]" /></node></hierarchy>`;
  const backend = new FakeBackend({
    screens: [{ treeXml: publishXml, package: "com.demo.app", activity: "com.demo.app.Editor" }],
  });
  const planner: Planner = {
    async next() {
      return {
        kind: "act",
        action: {
          primitive: "act.tap",
          channel: "L1",
          args: {},
          target: { text: "发布", bounds: [100, 400, 300, 480] },
          targetKey: "发布",
          inverse: null,
          intent: { content: "正文内容", target: "所有人", location: "com.demo.app/Editor" },
        },
      };
    },
  };
  const conn = await connect({ planner, backend });
  await conn.host.request("run.start", {
    runId: "run-publish-1",
    deviceId: "fake-device",
    scope: { kind: "account", account_id: "fake" },
    taskText: "发布一条笔记",
    allow: [],
    origin,
    budget: { maxSteps: 4 },
  });
  const fin = await conn.nextFinished();
  const pendingActionId = fin["pendingActionId"];
  assert.equal(typeof pendingActionId, "string", `应该停在提交点，实际结束为 ${String(fin["outcome"])}：${String(fin["result"])}`);
  return { ...conn, pendingActionId: pendingActionId as string };
}

describe("假宿主 × 引擎：续跑与待确认", () => {
  test("桌面在自报完成后中断，续做保留用量与声明，再次读屏核验而不重复点击", async t => {
    for (const limit of [0.02,0.01]) {
      const d = desktop(t);
      const conn = await connect({dataDir:d.dataDir,modelRoutes:d.modelRoutes,useModel:true});
      const writer = new TrajectoryWriter({root:join(d.dataDir,"trajectory"),fsync:false});
      const scope: Scope = {kind:"account",account_id:"fake"};
      const runId = "interrupted";
      const common = {run_id:runId,device_id:"fake-device",scope,source:"execution" as const,causation_id:null,subgoal_id:"task"};
      writer.append({...common,subgoal_id:null,type:"RunStarted",payload:{trigger:"user",origin:"chat",read_only:true,task_template:null,task_text:"打开设置",mode:"execution",playbook_id:null,pending_action_id:null,budget:{maxSteps:5,maxCostCny:limit}}});
      writer.append({...common,type:"SubgoalStarted",payload:{subgoal_id:"task",description:"打开设置",acceptance_rules:[]}});
      writer.append({...common,type:"ModelCalled",payload:{role:"execution_decision",model:"test-model",tokens:{input:1,output:1},input_refs:[],input_summary:"",output:"done",latency_ms:1,timed_out:false,cost:0.01}});
      writer.append({...common,type:"SubgoalAccepted",payload:{subgoal_id:"task",rule_results:{planner_claimed:true},claim:"已到设置"}});
      d.answers.push({verdict:"fail",reason:"当前仍在首页"});
      await conn.host.request("run.resume",{runId});
      const fin = await conn.nextFinished();
      assert.equal(fin["outcome"],limit === 0.01 ? "aborted" : "fail");
      assert.equal(conn.actRequests.length,0);
      assert.equal(d.requests.length,limit === 0.01 ? 0 : 1);
      assert.equal(fin["cost"],limit === 0.01 ? 0.01 : 0.011);
      if (limit === 0.01) assert.match(String(fin["progress"]), /已到设置.*待核实/s);
    }
  });

  test("中断的运行能续上：RunResumed 之后跑到结束", async () => {
    const conn = await connect();
    const scope: Scope = { kind: "account", account_id: "fake" };
    const writer = new TrajectoryWriter({ root: join(conn.dataDir, "trajectory"), fsync: false });
    const runId = "run-interrupted-1";
    writer.append({
      type: "RunStarted",
      run_id: runId,
      scope,
      device_id: "fake-device",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: {
        trigger: "user",
        task_template: null,
        task_text: "打开设置",
        // 只有执行模式的运行才允许续做；学习模式的运行中断后按设计结束（方案第 6 节）
        mode: "execution",
        playbook_id: null,
        pending_action_id: null,
      },
    });

    await conn.host.request("run.resume", { runId });
    const fin = await conn.nextFinished();
    assert.equal(fin["outcome"], "success");
    assert.ok(conn.events.some((e) => e.type === "RunInterrupted"), "续跑前先补记中断");
    assert.ok(conn.events.some((e) => e.type === "RunResumed"), "续做要落在轨迹里");
  });

  test("续跑只读取唯一作用域，握手设备不匹配时拒绝执行", async () => {
    const conn = await connect();
    const writer = new TrajectoryWriter({root:join(conn.dataDir,"trajectory"),fsync:false});
    for (const id of ["first","other"]) {
      writer.append({type:"RunStarted",run_id:id,device_id:"other-device",scope:{kind:"account",account_id:id},
        source:"execution",causation_id:null,subgoal_id:null,payload:{trigger:"user",task_text:"打开设置",task_template:null,
        mode:"execution",playbook_id:null,pending_action_id:null}});
      await assert.rejects(conn.host.request("run.resume", {runId:id}),/账号|设备|作用域/);
    }
    const bound = await connect({dataDir:conn.dataDir, scope:{kind:"account",account_id:"first"}});
    await assert.rejects(bound.host.request("run.start",{runId:"another",deviceId:"fake-device",scope:{kind:"account",account_id:"other"},
      taskText:"查看首页",origin:"chat",budget:{maxSteps:5}}),/账号/);
    await bound.host.request("run.resume",{runId:"other"});
    assert.match(String((await bound.nextFinished())["result"]),/找不到运行/);
    assert.equal(conn.actRequests.length,0);
  });

  test("已经结束的运行：明确告知不需要续跑，不当成功", async () => {
    const conn = await connect();
    const runId = "run-test-2";
    await conn.host.request("run.start", {
      runId,
      deviceId: "fake-device",
      scope: { kind: "account", account_id: "fake" },
      taskText: "打开设置",
      allow: [],
      origin: "shadow",
      budget: { maxSteps: 6 },
    });
    const first = await conn.nextFinished();
    assert.equal(first["outcome"], "success");

    await conn.host.request("run.resume", { runId });
    const again = await conn.nextFinished();
    assert.equal(again["outcome"], "fail");
    assert.match(String(again["result"]), /已经结束/);
  });

  test("待确认动作：拒绝后不执行任何提交", async () => {
    const conn = await publishFlow();
    const pendingActionId = conn.pendingActionId;
    const actsBefore = conn.actRequests.length;

    const reply = (await conn.host.request("pending.reject", { pendingActionId })) as Record<string, unknown>;
    assert.equal(reply["status"], "rejected");
    assert.ok(conn.events.some((e) => e.type === "PendingActionRejected"));
    assert.equal(conn.actRequests.length, actsBefore, "拒绝后不应该再有动作请求");
  });

  test("待确认动作：确认后回到提交点提交一次", async () => {
    const conn = await publishFlow();
    const before = conn.actRequests.length;

    const reply = (await conn.host.request("pending.confirm", { pendingActionId: conn.pendingActionId })) as Record<string, unknown>;
    assert.equal(reply["status"], "confirmed");
    assert.equal(typeof reply["submissionRunId"], "string", "确认后要跑一次提交任务");
    await conn.nextFinished();

    const submitted = conn.actRequests.slice(before);
    assert.ok(submitted.length >= 1, "要真的去点一次提交点");
    assert.equal((submitted[0]!.action as { target?: { text?: string } }).target?.text, "发布");
    assert.ok(conn.events.some((e) => e.type === "PendingActionConfirmed"));
  });
});

describe("假宿主 × 引擎：宿主底线", () => {
  test("派发后断线：持久化不确定回执，停止运行且不再读取或重发", async () => {
    const backend = new FakeBackend();
    let dispatched = false;
    const { events, fin, actRequests } = await runOnce({ backend: {
      async observe(id) {
        assert.equal(dispatched, false, "断线后不能依赖再次观察才能保存回执");
        return backend.observe(id);
      },
      async act() {
        dispatched = true;
        return { ok: false, outcomeUnknown: true, error: "掉线", errorCode: "device_offline", ms: 23, suggestion: "请核对手机" };
      },
    } });
    assert.equal(fin["outcome"], "fail");
    assert.match(String(fin["result"]), /核对手机/);
    assert.equal(actRequests.length, 1);
    const receipt = events.find((e) => e.type === "ActionExecuted")!.payload;
    assert.equal(receipt["outcome_unknown"], true);
    assert.equal(receipt["error_code"], "device_offline");
    assert.equal(receipt["device_ms"], 23);
    assert.equal(receipt["suggestion"], "请核对手机");
  });

  test("成功与结果未知互斥，回执损坏时也不能派发第二个动作", async () => {
    const malformed = { ok: true, outcomeUnknown: true };
    assert.equal(validate(message("device.act.result")!, malformed).ok, false);
    const backend = new FakeBackend();
    backend.act = async () => malformed;
    const { events, fin, actRequests } = await runOnce({ backend });
    assert.equal(fin["outcome"], "fail");
    assert.equal(actRequests.length, 1);
    assert.equal(events.find((e) => e.type === "ActionExecuted")?.payload["error_code"], "receipt_unavailable");
  });

  test("提交词被宿主拦下：引擎记成守卫拦截，不原样重试", async () => {
    const { events, fin, actRequests } = await runOnce({ floor: new HostFloor(["设置"]) });
    const blocked = events.filter((e) => e.type === "GuardDecided" && (e.payload["matched_rules"] as string[]).includes("host_floor"));
    assert.ok(blocked.length >= 1, "宿主拒绝要记成一次守卫拦截，而不是设备故障");
    assert.deepEqual(blocked[0]?.payload["verdict"], "block");
    assert.match(String(blocked[0]?.payload["reason"]), /^host_commit_denied/);
    // 同一个动作没有被反复重发：拦截之后引擎得换做法
    assert.ok(actRequests.length <= 2, `被拦的动作只应请求一次，实际 ${actRequests.length} 次`);
    assert.notEqual(fin["outcome"], "success", "被底线拦下不能算成功");
  });
});

// 真实 RPC、决策与 pi 适配器；在 fetch 边界截获全部请求，不启动服务。
function desktop(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "loop-chat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "partition");
  mkdirSync(dataDir);
  const requests: string[] = [];
  const answers: object[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(await new Request(input, init).text());
    const content = JSON.stringify(answers.shift() ?? { action: "fail" });
    const chunk = { choices: [{ delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  });
  const modelRoutes = {
    ...MODEL_ROUTES,
    consent: { ...MODEL_ROUTES.consent, uiTree: true },
    roles: { execution_decision: { endpoint: "local", model: "test-model", vision: true, price: { input: 1, output: 0 } } },
  };
  const frame = Buffer.from("fake-private-frame").toString("base64");
  class Phone extends FakeBackend {
    override async observe(id: string) {
      return { ...await super.observe(id), pngB64: frame };
    }
  }
  async function run(runId: string, origin = "chat", budget: { maxSteps?: number; maxCostCny?: number } = { maxSteps: 6 }, backend: DeviceBackend = new Phone()) {
    const conn = await connect({ dataDir, modelRoutes, backend, useModel: true });
    await conn.host.request("run.start", {
      runId, deviceId: "fake-device", scope: { kind: "account", account_id: "fake" }, taskText: "打开设置", targetApp: "com.demo.app", allow: [], origin, budget,
    });
    const fin = await conn.nextFinished();
    assertMessage("run.finished", fin);
    return { ...conn, fin };
  }
  return { run, dataDir, frame, requests, answers, modelRoutes, knowledge: () => KnowledgeStore.open(join(dataDir, "knowledge")) };
}

const tap = { action: "tap", element: 0 };
const done = { action: "done", reason: "看到了账号与安全" };
const pass = { verdict: "pass", reason: "已进入设置" };

describe("桌面对话：核验与学习", () => {
  for (const variant of ["rules", "same", "different"] as const) {
    test("同一模拟屏幕按实际落点外验，核对裁判路由和增量用量：" + variant, async t => {
      const d = desktop(t);
      if (variant === "different") {
        const routes = d.modelRoutes.roles as Record<string,unknown>;
        routes.judging = {...d.modelRoutes.roles.execution_decision,model:"reviewer"};
      }
      for (const reachesTarget of [true,false]) {
        const from = d.requests.length;
        if (reachesTarget) d.answers.push(tap);
        d.answers.push(done);
        if (variant !== "rules") d.answers.push(reachesTarget ? pass : {verdict:"fail",reason:"还在首页"});
        const {fin, events, actRequests} = await d.run(String(reachesTarget),variant === "rules" ? "shadow" : "chat");
        const terminal = events.filter(e => e.type === "ObservationTaken").at(-1);
        assert.equal(terminal?.payload["activity"] === "com.demo.app.Settings", reachesTarget);
        assert.equal(actRequests.length, Number(reachesTarget));
        const requests = d.requests.slice(from).map(text => JSON.parse(text));
        const decisions = 1 + Number(reachesTarget);
        assert.equal(requests.length,decisions + Number(variant !== "rules"));
        assert.equal(fin["cost"],requests.length * 0.001);
        if (variant !== "rules") {
          assert.equal(requests.at(-1).model,variant === "same" ? "test-model" : "reviewer");
          assert.equal(fin["outcome"] === "success",reachesTarget);
        } else assert.equal(fin["outcome"],"success");
      }
    });
  }

  test("诊断预览全程离线，任务、账号、序列号和模型正文不进入签名材料", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    const conn = await d.run("diagnostic-test");
    const ask = (fields: object) =>
      conn.host.request("feedback.diagnostic", { app: "com.demo.app", origin: "https://example.invalid", ...fields });
    const { recent } = (await ask({ op: "list" })) as { recent: { key: string }[] };
    assert.equal(recent.length, 1);
    const key = recent[0]!.key;
    const { preview } = (await ask({ op: "preview", key })) as {
      preview: { report: object; digest: string; previewedAt: number };
    };
    assert.doesNotMatch(
      JSON.stringify(preview),
      /打开设置|fake-device|fake-private|test-model|账号与安全|diagnostic-test|com\.demo|account_id|input_refs|args/,
    );
    const a = { op: "submit", key, digest: preview.digest, previewedAt: preview.previewedAt };
    await assert.rejects(ask(a));
    await assert.rejects(ask({ ...a, training: true, digest: "changed" }));
    await assert.rejects(ask({ ...a, training: false, previewedAt: Date.now() - 3600000 }));
    const { request } = (await ask({ ...a, training: false })) as { request: { body: string } };
    const body = JSON.parse(request.body);
    assert.deepEqual(body.report, preview.report);
    assert.equal(body.approval.training, false);
    assert.equal(body.report.steps[0].operation, "tap");
    assert.equal(d.requests.length, 3);
  });

  test("清空、中文输入都以同一聚焦框读回为准，迟到的帧只补读，失败后停止派发", async (t) => {
    const d = desktop(t);
    for (const mode of ["ok", "partial", "clear", "focus", "offline"]) {
      let reads = 0;
      class Editor extends FakeBackend {
        override async observe(id: string) {
          const frame = await super.observe(id);
          const edits = this.actions.length;
          if (edits === 2 && mode === "offline") throw Error("offline");
          const text =
            edits === 0 || mode === "clear"
              ? "旧词"
              : edits === 1 || reads++ === 0
                ? ""
                : mode === "partial"
                  ? "北"
                  : "北京";
          const field = edits === 2 && mode === "focus" ? "other" : "query";
          const treeXml =
            '<hierarchy><node class="android.widget.EditText" package="com.demo.app" resource-id="app:id/' +
            field +
            '" text="' +
            text +
            '" focused="true" enabled="true" bounds="[10,10][500,90]"/></hierarchy>';
          return { ...frame, treeXml };
        }
      }
      d.answers.length = 0;
      d.answers.push(
        { action: "clear" },
        { action: "input", text: "北京" },
        mode === "ok" ? done : { action: "input", text: "北京" },
        pass,
      );
      const { fin, actRequests, events } = await d.run("editor-" + mode, "chat", { maxSteps: 5 }, new Editor());
      const expected = [
        { kind: "text", text: "", clear: true },
        { kind: "text", text: "北京" },
      ];
      assert.deepEqual(
        actRequests.map((r) => r.action),
        expected.slice(0, 2),
        JSON.stringify(fin),
      );
      if (mode === "ok") {
        assert.equal(fin.outcome, "success");
        assert.ok(reads >= 2);
      } else {
        assert.equal(fin.outcome, "fail");
        assert.ok(
          events.some(
            (e) =>
                e.type === "ActionExecuted" && !e.payload.outcome_unknown &&
                e.payload.error_code === "input_unconfirmed_recoverable",
          ),
        );
      }
    }
  });

  test("决策按资源 ID 长按和按文字点击，经守卫传到宿主，拒绝同名和禁用项", async (t) => {
    const d = desktop(t);
    const treeXml =
      '<hierarchy><node package="com.demo.app" bounds="[0,0][1080,2400]">' +
      '<node text="选项" resource-id="app:id/more" clickable="true" long-clickable="true" bounds="[10,100][100,160]"/>' +
      '<node text="选项" clickable="true" bounds="[10,200][100,260]"/>' +
      '<node text="下一页" enabled="false" bounds="[10,300][100,360]"/>' +
      '<node text="设置" clickable="true" bounds="[10,400][100,460]"/></node></hierarchy>';
    const backend = new FakeBackend({ screens: [{ package: "com.demo.app", activity: "com.demo.app.Main", treeXml }] });
    const conn = await connect({
      backend,
      dataDir: d.dataDir,
      modelRoutes: d.modelRoutes,
      useModel: true,
      longPress: true,
    });
    d.answers.push(
      { action: "long_press", locator: { text: "选项" } },
      { action: "long_press", locator: { resource_id: "app:id/more" } },
      { action: "tap", locator: { text: "下一页" } },
      { action: "tap", locator: { text: "设置" } },
      done,
      pass,
    );
    await conn.host.request("run.start", {
      runId: "by-locator",
      deviceId: "fake-device",
      scope: { kind: "user" },
      taskText: "长按选项再进入设置",
      targetApp: "com.demo.app",
      origin: "chat",
      budget: { maxSteps: 6 },
    });
    const fin = await conn.nextFinished();
    assert.deepEqual(
      conn.actRequests.map((r) => r.action),
      [
        {
          kind: "longPress",
          target: {
            text: "选项",
            resource_id: "app:id/more",
            locator: { resource_id: "app:id/more" },
            bounds: [10, 100, 100, 160],
          },
        },
        { kind: "tap", target: { text: "设置", locator: { text: "设置" }, bounds: [10, 400, 100, 460] } },
      ],
      JSON.stringify(fin),
    );
    assert.equal(conn.events.filter((e) => e.type === "GuardDecided").length, 2);
    assert.match(d.requests[1]!, /无法唯一定位/);
    assert.match(d.requests[3]!, /不可点/);
  });
  test("搜索示范只在当前分区保存结构，独立复验通过后可复用，错版本和错目标不派发", async t => {
    const d = desktop(t);
    const app = "com.xingin.xhs";
    const env = { version: "9.49.0", locale: "zh-CN" };
    writeFileSync(join(d.dataDir, "scope.json"), JSON.stringify({ app }));
    const xml = (body: string) => '<hierarchy><node package="com.xingin.xhs" bounds="[0,0][1080,2400]">' + body + '</node></hierarchy>';
    const from = { activity: ".IndexActivityV2", treeXml: xml('<node text="搜索" clickable="true" bounds="[50,100][200,200]"/><node text="私人文字" bounds="[0,250][100,300]"/>') };
    const to = { activity: ".GlobalSearchActivity", treeXml: xml('<node class="android.widget.EditText" focused="true" bounds="[20,50][800,140]"/>') };
    const input = { app, ...env, from, to };
    const fresh = () => connect({ dataDir: d.dataDir, modelRoutes: d.modelRoutes, useModel: true,
      backend: new FakeBackend({ screens: [from, to].map(frame => ({ ...frame, package: app })) }) });
    const conn = await fresh();
    const save = (params: object) => conn.host.request("knowledge.demonstrateSearch", params) as Promise<{ id: string }>;
    await assert.rejects(save({ ...input, to: from }));
    await assert.rejects(save({ ...input, app: "com.ss.android.ugc.aweme" }));
    const plan = { app, ...from, screen: { width: 1080, height: 2400 }, operation: "explore_search" };
    const target = await conn.host.request("android.plan", plan);
    assert.deepEqual(target, { action: { kind: "tap", target: { text: "搜索", bounds: [50, 100, 200, 200] } } });
    for (const patch of [{ activity: ".ChatActivity" }, { keyword: "隐私" }, { treeXml: to.treeXml }]) {
      assert.deepEqual(await conn.host.request("android.plan", { ...plan, ...patch }), { action: null });
    }
    await assert.rejects(save({ ...input, exploration: true, to: { ...to, activity: ".ChatActivity" } }));
    const { id } = await save({ ...input, exploration: true });
    const explored = await conn.host.request("knowledge.inventory", { app, ...env }) as { skills: Array<{source:string;verified:boolean}> };
    assert.equal(explored.skills[0]?.source, "exploration");
    assert.equal(explored.skills[0]?.verified, false);
    assert.equal((await save(input)).id, id);
    assert.doesNotMatch(readFileSync(join(d.dataDir, "demonstrations/search.json"), "utf8"), /私人文字|treeXml|<node/);
    const info = async () => (await conn.host.request("knowledge.inventory", { app, ...env }) as {
      skills: Array<{ id: string; source: string; verified: boolean; version: string }> }).skills;
    const pending = await info();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.source, "demonstration");
    assert.equal(pending[0]?.verified, false);
    const task = { runId: "verify-demo", deviceId: "fake-device", targetApp: app, appEnvironment: env,
      scope: { kind: "account", account_id: "fake" }, taskText: "只读复验导航技能", budget: { maxSteps: 5 },
      origin: "revalidation", readOnly: true, trialSkillId: id, playbookId: id, manualTrialVersion: pending[0]!.version };
    await assert.rejects(conn.host.request("run.start", { ...task, appEnvironment: { ...env, version: "10.0.0" } }));
    await assert.rejects(conn.host.request("run.start", { ...task, manualTrialVersion: undefined }));
    assert.equal(conn.actRequests.length, 0);
    await conn.host.request("run.start", task);
    const result = await conn.nextFinished();
    assert.equal(result.outcome, "success", JSON.stringify(result));
    assert.equal(conn.actRequests.length, 1);
    assert.equal(d.requests.length, 0);
    assert.equal((await info())[0]?.verified, true);
    d.answers.push({action:"fail", reason:"已核对入口，结束模拟"});
    const again = await fresh();
    await again.host.request("run.start", { runId: "reuse-demo", deviceId: task.deviceId, targetApp: app,
      appEnvironment: env, scope: task.scope, taskText: "在小红书搜索「咖啡」", budget: { maxSteps: 2 }, origin: "chat" });
    await again.nextFinished();
    assert.deepEqual(again.events.find(e => e.type === "ActionRequested")?.payload.via_skill, { skill_id: id, version: pending[0]!.version });
  });
  test("三次独立核验形成页面经验，空闲复验通过才能调用固化技能，版本变化交回模型", async (t) => {
    const d = desktop(t);
    const app = "com.demo.app";
    const env = { version: "1.2.3", locale: "zh-CN" };
    const run = async (runId: string, extra: Record<string, unknown> = {}) => {
      const conn = await connect({ dataDir: d.dataDir, modelRoutes: d.modelRoutes, useModel: true });
      await conn.host.request("run.start", { runId, deviceId: "fake-device", scope: { kind: "account", account_id: "fake" },
        origin: "chat", targetApp: app, appEnvironment: env, taskText: "打开设置", budget: { maxSteps: 6 }, ...extra });
      const fin = await conn.nextFinished();
      assert.equal(fin["outcome"], "success", JSON.stringify(fin));
      return conn;
    };
    for (let i = 0; i < 3; i++) {
      d.answers.push(tap, done, pass);
      await run("learn-" + i);
    }
    const knowledge = d.knowledge();
    const graph = knowledge.graph(app)!;
    const edge = graph.toSnapshot().edges[0]!;
    assert.equal(edge.lastVerifiedVersion, env.version);
    assert.equal(edge.outcomes.length, 3);
    assert.equal(new Set(edge.outcomes.map(o => o.runId)).size, 3);
    const fp = graph.node(edge.from)!.fingerprints[0]!;
    const hints = (version: string) => knowledge.pageHints(app, fp, { ...env, version }, { width: 1080, height: 2400 }, "打开设置", Date.now());
    assert.match(hints(env.version).join(""), /设置/);
    assert.deepEqual(hints("2.0"), []);
    assert.deepEqual(knowledge.sectionTabs(app), []);
    const conn = await connect({ dataDir: d.dataDir });
    const queue = await conn.host.request("knowledge.revalidation_queue", { limit: 1, localTrials: true }) as { jobs: Array<{ trialSkillId: string; playbookId: string }> };
    const job = queue.jobs[0]!;
    assert.match(job.trialSkillId, /^fix[.]/);
    const usage = () => SkillManager.open(join(d.dataDir, "skills")).usageOf(job.trialSkillId)!;
    assert.equal(usage().state, "candidate");
    const trial = await run("verify", { origin: "revalidation", readOnly: true, ...job });
    assert.equal(trial.events.filter(e => e.type === "ModelCalled").length, 0);
    assert.equal(usage().state, "active");
    assert.equal(knowledge.allPlaybooks()[0]!.outcomes.length, d.knowledge().allPlaybooks()[0]!.outcomes.length);
    d.answers.push(done, pass);
    const used = await run("reuse", { taskText: "帮我打开设置" });
    const action = used.events.find(e => e.type === "ActionRequested")!;
    assert.deepEqual(action.payload["via_skill"], { skill_id: job.trialSkillId, version: usage().verifiedVersion });
    d.answers.push(tap, done, pass);
    const updated = await run("upgrade", { appEnvironment: { ...env, version: "2.0" } });
    assert.equal(updated.events.find(e => e.type === "ActionRequested")!.payload["via_skill"], null);
    const info = async (version: string) => conn.host.request("knowledge.inventory", { app, version, locale: env.locale }) as Promise<{
      recent: { eligible:number; completed:number }; pages: number; covered: number; attempts: number; independent: number; skills: { id: string; verified: boolean }[];
    }>;
    const first = await info(env.version);
    assert.equal(first.pages, 2);
    assert.equal(first.covered, 1);
    assert.equal(first.attempts, 1);
    assert.equal(first.recent.eligible, 4);
    assert.equal(first.recent.completed, 1);
    assert.equal(first.independent, 1);
    assert.equal(first.skills[0]?.verified, true);
    assert.equal((await info("2.0")).skills[0]?.verified, false);
    const manual = await run("manual", { origin: "revalidation", readOnly: true, ...job,
      manualTrialVersion: usage().verifiedVersion, appEnvironment: { ...env, version: "2.0" } });
    assert.equal(manual.events.filter(e => e.type === "ModelCalled").length, 0);
    assert.equal((await info("2.0")).skills[0]?.verified, true);
  });

  test("只有执行路由、只授权文字：核验后才报成功，裁判计费，所有请求均不发截图", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    const { fin, events } = await d.run("learn");
    assert.equal(fin["outcome"], "success", String(fin["result"]));
    assert.equal(d.requests.length, 3);
    assert.ok(d.requests.every((r) => !r.includes(d.frame) && !r.includes("image_url")));
    assert.match(d.requests[2]!, /账号与安全/);
    assert.equal(fin["result"], done.reason);
    assert.equal(fin["cost"], 0.003);
    assert.deepEqual(events.filter((e) => e.type === "ModelCalled").map((e) => e.payload["role"]), ["execution_decision", "execution_decision", "judging"]);
    assert.equal(d.knowledge().allPlaybooks().length, 1);
  });

  test("只打开应用：恢复到非首页也不返回，前台不符不能报成功", async (t) => {
    const d = desktop(t);
    for (const matches of [true, false]) {
      const phone = new FakeBackend();
      const conn = await connect({ dataDir: d.dataDir, modelRoutes: d.modelRoutes, backend: phone, useModel: true });
      d.answers.push({ action: "back" }, done, pass);
      await conn.host.request("run.start", {
        runId: `open-${matches}`, deviceId: "fake-device", scope: { kind: "account", account_id: "fake" },
        taskText: "只打开抖音，停在打开后的界面，不做其他操作（不滑动、不点击任何按钮、不搜索、不点赞）", targetApp: matches ? "com.demo.app" : "com.other.app",
        allow: [], origin: "chat", budget: { maxSteps: 4 },
      });
      const fin = await conn.nextFinished();
      assert.equal(conn.actRequests.length, 0);
      assert.equal(fin["outcome"], matches ? "success" : "fail");
      if (matches) {
        assert.ok(conn.events.filter(e => e.type === "ObservationTaken").length >= 2);
        assert.ok(conn.events.some(e => e.type === "SubgoalAccepted" && e.payload["claim"]));
      }
    }
    assert.equal(d.requests.length, 0);
  });

  test("同名目标不能跨应用复用流程、技能或记忆", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    await d.run("learn-other");
    const original = d.knowledge().allPlaybooks()[0]!;
    const other = "com.ss.android.ugc.aweme";
    SkillManager.open(join(d.dataDir, "skills")).apply([{ op: "create", id: "fix.other", content: {
      name: "旧应用技能", description: "旧应用入口", notes: "任务模板：打开设置", app: original.app,
      steps: [{ primitive: "act.tap", target: { text: "设置" } }],
    } }], { now: Date.now(), actor: "agent" });
    MemoryStore.open(join(d.dataDir, "memory")).apply("memory", [{ action: "add", app: original.app, text: "旧应用专属记忆", pinned: true }], { now: Date.now() });
    class OtherPhone extends FakeBackend {
      override async observe(id: string) {
        const frame = await super.observe(id);
        return { ...frame, package: other, activity: other + ".Main", treeXml: frame.treeXml?.replaceAll(original.app, other) ?? null };
      }
    }
    d.requests.length = 0;
    d.answers.push(tap, done, pass);
    const conn = await connect({ dataDir: d.dataDir, modelRoutes: d.modelRoutes, backend: new OtherPhone(), useModel: true });
    await conn.host.request("run.start", {
      runId: "fresh-app", deviceId: "fake-device", scope: { kind: "account", account_id: "fake" },
      taskText: "打开设置", targetApp: other, allow: [], origin: "chat", budget: { maxSteps: 6 },
    });
    const fin = await conn.nextFinished();
    assert.equal(conn.events[0]!.payload["target_app"], other);
    assert.equal(conn.events[0]!.payload["playbook_id"], null);
    assert.doesNotMatch(d.requests[0]!, /旧应用|com\.demo\.app|RECENT RUNS/);
    assert.equal(fin["outcome"], "success", String(fin["result"]));
  });

  test("重启后按经验从当前帧重新定位，晋升后一次只计一票，shadow 不学习", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    await d.run("first");
    const pb = d.knowledge().allPlaybooks()[0]!;
    for (const id of ["second", "third", "trusted"]) {
      const trusted = id === "trusted";
      if (!trusted) d.answers.push(tap);
      d.answers.push(done, pass);
      const { events, actRequests, fin } = await d.run(id);
      assert.equal(fin["outcome"], "success", String(fin["result"]));
      assert.equal(events[0]!.payload["playbook_id"], trusted ? pb.id : null);
      assert.equal(events.filter((e) => e.type === "ModelCalled").length, trusted ? 2 : 3);
      assert.equal(actRequests.length, 1);
      assert.deepEqual(actRequests[0]!.action, { kind: "tap", target: { text: "设置", bounds: [100, 200, 500, 300],
        ...(trusted ? { locator: { text: "设置" } } : {}) } });
    }
    const before = d.knowledge().playbook(pb.id)!;
    assert.equal(before.outcomes.length, 4);
    assert.equal(SkillManager.open(join(d.dataDir, "skills")).list().length, 0);
    d.answers.push(done);
    const shadow = await d.run("eval", "shadow");
    assert.equal(shadow.events[0]!.payload["mode"], "execution");
    assert.equal(shadow.fin["outcome"], "success");
    assert.deepEqual(d.knowledge().playbook(pb.id), before);
    d.answers.push(done, pass);
    await d.run("after");
    assert.equal(d.knowledge().playbook(pb.id)!.outcomes.length, 5);
  });

  test("桌面先回报执行费用，重启后反思按运行领取一次并单独记费", async t => {
    const d = desktop(t);
    const roles = d.modelRoutes.roles as Record<string,unknown>;
    roles.learning = roles.execution_decision;
    const options = {dataDir:d.dataDir,modelRoutes:d.modelRoutes,useModel:true,deferred:true};
    const conn = await connect(options);
    d.answers.push(tap,done,pass,{operations:[{target:"memory",action:"add",text:"搜索入口在顶部"}]});
    await conn.host.request("run.start",{runId:"deferred",deviceId:"fake-device",scope:{kind:"account",account_id:"fake"},
      taskText:"打开设置",targetApp:"com.demo.app",origin:"chat",budget:{maxSteps:6}});
    const fin = await conn.nextFinished();
    assert.equal(fin["cost"],0.003);
    assert.equal(d.requests.length,3);
    assert.equal(fin["learningPending"],true);
    const resumed = await connect(options);
    const consume = (account = "fake") => resumed.host.request("memory.reflectPending",{account}) as Promise<{calls:{cost:number;model:string}[]}>;
    assert.equal((await consume("other")).calls.length,0);
    assert.equal(d.requests.length,3);
    await assert.rejects(resumed.host.request("memory.reflectPending",{}), /account/);
    const [a,b] = await Promise.all([consume(),consume()]);
    const calls = [...a.calls,...b.calls];
    assert.equal(calls.length,1);
    assert.equal(calls[0]?.cost,0.001);
    assert.equal((await consume()).calls.length,0);
    assert.equal(d.requests.length,4);
    assert.equal(MemoryStore.open(join(d.dataDir,"memory")).list()[0]?.text,"搜索入口在顶部");
  });

  test("宿主写账前退出，恢复原费用回执直到确认，禁止再调模型", async t => {
    const d = desktop(t);
    const roles = d.modelRoutes.roles as Record<string,unknown>;
    roles.learning = roles.execution_decision;
    const options = {dataDir:d.dataDir,modelRoutes:d.modelRoutes,useModel:true,deferred:true};
    const conn = await connect(options);
    d.answers.push(tap,done,pass,{operations:[]});
    await conn.host.request("run.start",{runId:"charge",deviceId:"fake-device",scope:{kind:"account",account_id:"fake"},
      taskText:"打开设置",targetApp:"com.demo.app",origin:"chat",budget:{maxSteps:6}});
    await conn.nextFinished();
    const consume = (host: typeof conn.host, extra = {}) => host.request("memory.reflectPending",{
      account:"fake",durable:true,...extra,
    }) as Promise<{calls:{receiptId:string;cost:number}[]}>;
    const first = await consume(conn.host);
    const id = first.calls[0]?.receiptId;
    assert.ok(id);
    const restarted = await connect(options);
    assert.deepEqual(await consume(restarted.host,{account:"other"}),{calls:[]});
    assert.deepEqual(await consume(restarted.host),first);
    assert.deepEqual(await consume(restarted.host,{ack:id}),{calls:[]});
    assert.deepEqual(await consume(restarted.host),{calls:[]});
    assert.equal(d.requests.length,4);
  });

  test("桌面执行失败后后台先复盘再做失败研究，分别记费且不重复研究", async t => {
    const d = desktop(t);
    const roles = d.modelRoutes.roles as Record<string,unknown>;
    roles.learning = roles.execution_decision;
    const conn = await connect({dataDir:d.dataDir,modelRoutes:d.modelRoutes,useModel:true,deferred:true});
    const failure = {action:"fail",reason:"页面缺少入口"};
    d.answers.push(failure,failure,{operations:[]},{summary:"需要核对页面",rootCause:{layer:"page"}});
    await conn.host.request("run.start",{runId:"research",deviceId:"fake-device",scope:{kind:"account",account_id:"fake"},
      taskText:"打开设置",targetApp:"com.demo.app",origin:"chat",budget:{maxSteps:6}});
    const fin = await conn.nextFinished();
    assert.equal(fin["outcome"],"fail");
    assert.equal(d.requests.length,2);
    const consume = () => conn.host.request("memory.reflectPending",{account:"fake"}) as Promise<{calls:{kind:string;cost:number}[]}>;
    const first = await consume();
    const second = await consume();
    assert.deepEqual([...first.calls,...second.calls].map(c=>[c.kind,c.cost]),[["reflection",0.001],["research",0.001]]);
    assert.equal((await consume()).calls.length,0);
    assert.equal(d.requests.length,4);
  });

  test("后台失败研究连续两次缺少结论后结束，空闲轮询不会继续扣费", async t => {
    const d = desktop(t);
    const roles = d.modelRoutes.roles as Record<string,unknown>;
    roles.learning = roles.execution_decision;
    const conn = await connect({dataDir:d.dataDir,modelRoutes:d.modelRoutes,useModel:true,deferred:true});
    const failure = {action:"fail",reason:"页面缺少入口"};
    d.answers.push(failure,failure,{operations:[]},{},{},{});
    await conn.host.request("run.start",{runId:"research-limit",deviceId:"fake-device",scope:{kind:"account",account_id:"fake"},
      taskText:"打开设置",targetApp:"com.demo.app",origin:"chat",budget:{maxSteps:6}});
    await conn.nextFinished();
    const jobs = [];
    for (let i = 0; i < 4; i++) {
      const result = await conn.host.request("memory.reflectPending",{account:"fake"}) as {calls:{kind:string}[]};
      jobs.push(...result.calls.map(call => call.kind));
    }
    assert.deepEqual(jobs,["reflection","research","research"]);
  });

  test("配置了 learning 角色：运行后反思把记忆写进 dataDir/memory；没配就不反思", async (t) => {
    const d = desktop(t);
    (d.modelRoutes.roles as Record<string, unknown>).learning = { endpoint: "local", model: "test-model", vision: false };
    d.answers.push(tap, done, pass, { operations: [{ target: "memory", action: "add", text: "设置入口在「我」页", app: "com.example" }] });
    const { fin } = await d.run("reflect");
    assert.equal(fin["outcome"], "success");
    const memory = MemoryStore.open(join(d.dataDir, "memory"));
    assert.equal(memory.list("memory").length, 1);
    assert.equal(memory.list("memory")[0]!.text, "设置入口在「我」页");
    assert.equal(memory.list("memory")[0]!.app, "com.example");
    assert.equal(d.requests.length, 4, "规划 2 次 + 裁判 1 次 + 反思 1 次");
  });

  test("证据不足时只补读一次再裁决，不重放设备动作", async t => {
    const d = desktop(t);
    d.answers.push(tap, done, {verdict:"uncertain",reason:"缺少终点标题"}, pass);
    const {fin,actRequests,events} = await d.run("reread");
    assert.equal(fin["outcome"],"success");
    assert.equal(actRequests.length,1);
    assert.equal(d.requests.length,4);
    assert.match(d.requests[3]!,/缺少终点标题/);
    assert.equal(fin["cost"],0.004);
    const first = events.findIndex(e => e.type === "ModelCalled" && e.payload["role"] === "judging");
    assert.ok(first >= 0 && events.slice(first + 1).some(e => e.type === "ObservationTaken"));
  });

  test("裁判否定、拿不准或不可用：自报与运行终态区分，不产生经验", async (t) => {
    const d = desktop(t);
    for (const verdict of ["fail", "uncertain", "broken"]) {
      d.answers.push(tap, done, { verdict, reason: "证据不足" });
      const { fin, events } = await d.run(verdict);
      assert.equal(fin["selfReported"], "success");
      assert.equal(fin["outcome"], "fail");
      assert.equal(events.find((e) => e.type === "RunFinished")!.payload["outcome"], "fail");
      assert.match(String(fin["result"]), /核验未通过/);
      assert.equal(d.knowledge().allPlaybooks().length, 0);
    }
  });

  test("模型能看图且同意时可核验截图，不以过程图冒充终点", async (t) => {
    const d = desktop(t);
    d.modelRoutes.consent.screenshots = true;
    d.answers.push(tap, done);
    class Missing extends FakeBackend {
      override async observe(id: string) {
        const obs = await super.observe(id);
        return { ...obs, pngB64: obs.activity.endsWith("Main") ? d.frame : null };
      }
    }
    const { fin } = await d.run("missing", "chat", {}, new Missing());
    assert.equal(fin["outcome"], "fail");
    assert.equal(d.requests.length, 2);
    assert.equal(d.knowledge().allPlaybooks().length, 0);
    d.answers.push(tap, done, pass);
    assert.equal((await d.run("vision")).fin["outcome"], "success");
    assert.ok(d.requests.at(-1)!.includes(d.frame));
  });

  test("最后一次点击用完动作预算仍可读屏验收，禁止再派发动作", async t => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    const reached = await d.run("last-action", "chat", {maxSteps:1});
    assert.equal(reached.fin["outcome"], "success");
    assert.equal(reached.actRequests.length, 1);
    assert.equal(reached.fin["steps"], 1);
    assert.equal(d.requests.length, 3);
    d.answers.push(tap, tap);
    const over = await d.run("last-action-block", "chat", {maxSteps:1});
    assert.equal(over.fin["outcome"], "aborted");
    assert.equal(over.actRequests.length, 1);
  });

  test("预算耗尽后不能再请求核验或把自报当成功", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done);
    const { fin } = await d.run("over", "chat", { maxCostCny: 0.002 });
    assert.equal(fin["outcome"], "aborted");
    assert.equal(d.requests.length, 2);
    assert.equal(d.knowledge().allPlaybooks().length, 0);
  });

  test("重复 runId 不能回报上次成功或再次学习", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    await d.run("duplicate");
    const { fin, actRequests } = await d.run("duplicate");
    assert.equal(fin["outcome"], "fail");
    assert.equal(actRequests.length, 0);
    assert.equal(d.knowledge().allPlaybooks()[0]!.outcomes.length, 1);
  });

  test("旧宿主误拦普通按钮不再触发二次确认，也不能把未执行的动作当成功", async (t) => {
    const d = desktop(t);
    d.answers.push(tap, done, pass);
    const phone = new FakeBackend({ floor: new HostFloor(["设置"]) });
    const { fin, actRequests } = await d.run("blocked", "chat", {}, phone);
    assert.equal(actRequests.length, 1);
    assert.equal(fin["outcome"], "fail");
    assert.equal(fin["pendingActionId"], undefined);
    assert.equal(fin["pendingWord"], undefined);
    assert.equal(d.requests.length, 2, "拒绝后允许重新规划，不等待卡片确认");
    assert.equal(d.knowledge().allPlaybooks().length, 0);
  });

  test("规划期间收到停止，不再执行设备动作、复核或学习", async (t) => {
    const d = desktop(t);
    let conn: Conn;
    const planner: Planner = {
      async next(view) {
        await conn.host.request("run.stop", { runId: view.task.runId, reason: "user" });
        return scriptedPlanner().next(view);
      },
    };
    conn = await connect({ planner, modelRoutes: d.modelRoutes });
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    await conn.host.request("run.start", {
      runId: "stop", deviceId: "fake-device", scope: { kind: "account", account_id: "fake" }, taskText: "打开设置", allow: [], origin: "chat", budget: { maxSteps: 6 },
    });
    const fin = await conn.nextFinished();
    assert.equal(fin["outcome"], "aborted");
    assert.equal(conn.actRequests.length, 0);
    assert.equal(d.requests.length, 0);
  });

  test("知识写盘失败仍如实结束，不因学习失败重做动作", async (t) => {
    const d = desktop(t);
    writeFileSync(join(d.dataDir, "evolution"), "not a directory");
    d.answers.push(tap, done, pass);
    const { events, fin, actRequests } = await d.run("storage");
    assert.equal(fin["outcome"], "success");
    assert.equal(actRequests.length, 1);
    const feedback = events.filter((e) => e.type === "ReuseRecorded");
    assert.equal(feedback.length, 1);
    assert.match(JSON.stringify(feedback), /知识写入失败/);
  });

  test("两条回复无按钮授权也直接提交并逐条核验", async (t) => {
    const d = desktop(t);
    const backend = new FakeBackend({ screens: ["第一条", "第二条", ""].map(text => ({
      package: "com.demo.app", activity: "com.demo.app.Editor",
      treeXml: '<hierarchy><node class="android.widget.EditText" package="com.demo.app" text="' + text + '" focused="true" enabled="true" bounds="[10,10][500,90]"/><node class="android.widget.Button" package="com.demo.app" text="发送" enabled="true" clickable="true" bounds="[10,100][100,160]"/></hierarchy>',
    })) });
    const planner: Planner = { async next({observation}) {
      const content = observation.composerText;
      if (!content) return {kind:"claim_done", evidence:"列表显示两条回复"};
      return { kind:"act", action:{primitive:"act.tap", channel:"L1", args:{}, target:{text:"发送", bounds:[10,100,100,160]},
        targetKey:null, inverse:null, intent:{content, target:"评论", location:"回复页"}} };
    }};
    const conn = await connect({backend, planner, dataDir:d.dataDir, modelRoutes:d.modelRoutes});
    d.answers.push({ verdict:"pass", reason:"逐条核验通过" });
    await conn.host.request("run.start", {runId:"reply-two", deviceId:"fake-device", scope:{kind:"account",account_id:"fake"},
      taskText:"回复两条评论", origin:"chat", budget:{maxSteps:6}});
    const fin = await conn.nextFinished();
    assert.equal(fin["pendingActionId"], undefined);
    assert.equal(conn.actRequests.length, 2);
    assert.equal(fin["runId"], "reply-two");
    assert.equal(fin["outcome"], "success", String(fin["result"]));
    assert.equal(fin["result"], "列表显示两条回复");
    assert.equal(d.requests.length, 1);
  });

});

describe("失败原因说人话", () => {
  test("宿主拒绝直接用人话，超时和断连也翻成人话", () => {
    assert.equal(
      failureText(new RpcError(RPC_ERRORS.refused, "你正在操作手机，这一步先没有做")),
      "你正在操作手机，这一步先没有做",
    );
    const timeout = failureText(new RpcError(RPC_ERRORS.timeout, "device.observe 在 30000ms 内没有应答"));
    assert.match(timeout, /超时/);
    assert.ok(!/device\.observe|30000|RpcError/.test(timeout), timeout);
    assert.equal(failureText(new RpcError(RPC_ERRORS.closed, "连接已经关闭")), "和手机的连接断了，这一步先停了");
    assert.equal(failureText(new Error("设备动作结果未知")), "设备动作结果未知");
  });
});
