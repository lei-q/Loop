import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { signConstitution, type SignedConstitutionOptions } from "../../src/governance/constitution.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { PassThrough } from "node:stream";
import type { Planner } from "../../src/execution/loop.ts";
import { assertMessage, PROTOCOL_VERSION, validate, message } from "../../src/shared/protocol.ts";
import { RpcEndpoint } from "../../src/shared/rpc.ts";
import { TrajectoryWriter } from "../../src/trajectory/writer.ts";
import type { Scope } from "../../src/trajectory/events.ts";
import { FakeBackend, HostFloor, type DeviceBackend } from "./backend.ts";
import { Engine } from "./engine.ts";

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
  const dataDir = mkdtempSync(join(tmpdir(), "loop-host-"));
  const engineToHost = new PassThrough();
  const hostToEngine = new PassThrough();
  const engineEndpoint = new RpcEndpoint(hostToEngine, engineToHost, { timeoutMs: 5000 });
  new Engine(engineEndpoint, {
    plannerFactory: () => opts.planner ?? scriptedPlanner(),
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
        void host.request("assistance.answer", { runId: r.runId, answer: "done" });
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
    primitiveManifest: ["act.tap"],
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
  test("桌面设置只注入执行决策模型，不需要默认路由或外部文件", async (t) => {
    const conn = await connect({ modelRoutes: {
      consent: { screenshots: false, uiTree: true, acknowledgedAt: "2026-12-14T00:00:00Z" },
      endpoints: { main: { baseUrl: "https://example.invalid/v1", apiKey: "fixture" } },
      roles: { execution_decision: { endpoint: "main", model: "test-model", vision: false } },
    } });
    t.after(() => rmSync(conn.dataDir, { recursive: true, force: true }));
    assert.equal(conn.reply["schemaVersion"], 1);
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

  test("握手应答符合契约，运行从 RunStarted 走到 RunFinished", async () => {
    const { reply, events, fin } = await runOnce();
    assert.equal(typeof reply["kernelVersion"], "string");
    assert.deepEqual(reply["capabilities"], ["shadow", "resume", "sandbox"]);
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
  test("引擎发起协助请求，宿主答复后人处理的结果被采纳", async () => {
    const { events, fin, assistanceRequests } = await runOnce({ planner: assistancePlanner(), assist: true });
    assert.equal(assistanceRequests.length, 1, "只发一次协助请求");
    const req = assistanceRequests[0]!;
    assert.equal(req["kind"], "security");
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
async function publishFlow(): Promise<Conn & { pendingActionId: string }> {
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
    origin: "shadow",
    budget: { maxSteps: 4 },
  });
  const fin = await conn.nextFinished();
  const pendingActionId = fin["pendingActionId"];
  assert.equal(typeof pendingActionId, "string", `应该停在提交点，实际结束为 ${String(fin["outcome"])}：${String(fin["result"])}`);
  return { ...conn, pendingActionId: pendingActionId as string };
}

describe("假宿主 × 引擎：续跑与待确认", () => {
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
    // 回报的是那次运行原来的结果，但要说清楚「没有续做」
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
