/**
 * 假宿主（M1 靶子）：spawn 一个真正的引擎进程，用 JSON-RPC 跟它说话。
 *
 * 目的是把契约 §1–§3 跑一遍真消息，而不是在测试里 mock：
 * 握手字段、事件顺序、`actionId` 对齐、超时、`blocked` 往返，都在这里先暴露。
 *
 * 用法：
 *   node scripts/host/fake-host.ts --task "打开设置"                      # 内存假设备，不碰手机
 *   node scripts/host/fake-host.ts --task "打开设置" --device adb --serial 172.25.58.1:5555
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveModelsConfig } from "../../src/models/config.ts";
import { PROTOCOL_VERSION, assertMessage } from "../../src/shared/protocol.ts";
import { RpcEndpoint } from "../../src/shared/rpc.ts";
import { newRunId } from "../../src/execution/ids.ts";
import { focusedInput, parseUiTreeSafe } from "../../src/device/ui-tree.ts";
import { AdbBackend, FakeBackend, HostFloor, type DeviceBackend } from "./backend.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
};

const taskText = flag("--task");
// 空闲调度不需要指定任务：任务来自引擎给的复验队列
const offlineProbe = argv.includes("--inventory") || argv.includes("--plan-scroll") || argv.includes("--plan-category") || argv.includes("--demonstrate-search");
if (!taskText && !argv.includes("--idle-revalidate") && !offlineProbe) {
  console.error("用法：node scripts/host/fake-host.ts --task \"要做的事\" [--device fake|adb] [--serial 序列号] [--models path] [--data-dir path] [--steps N] [--trace]");
  console.error("      node scripts/host/fake-host.ts --idle-revalidate [--device adb --serial 序列号] [--limit N] [--stale-days D]");
  process.exit(2);
}
const deviceKind = flag("--device") ?? "fake";
const serial = flag("--serial") ?? process.env["LOOP_DEVICE_SERIAL"] ?? "";
const steps = Number(flag("--steps") ?? 15);
const trace = argv.includes("--trace");
// 空闲调度：宿主在空闲窗口问引擎「哪些流程该重验」，再按队列逐条走 run.start
const idleMode = argv.includes("--idle-revalidate");
const dataDir = flag("--data-dir") ?? fileURLToPath(new URL("../../host-dev/", import.meta.url));
const modelsFile = flag("--models") ?? fileURLToPath(new URL("../../models.local.json", import.meta.url));

if (deviceKind === "adb" && serial === "") {
  console.error("--device adb 需要 --serial（或设置 LOOP_DEVICE_SERIAL）");
  process.exit(2);
}

// 模型路由由宿主下发（契约 §1.2）：宿主读配置文件，引擎只收路由
let modelRoutes: unknown;
try {
  modelRoutes = offlineProbe ? { consent: { screenshots: false, uiTree: false, acknowledgedAt: "local" }, roles: {}, endpoints: {} }
    : resolveModelsConfig({ fallbackFile: modelsFile });
} catch (e) {
  console.error(`读不到模型配置（${modelsFile}）：${(e as Error).message}`);
  process.exit(2);
}

// 宿主底线：提交词要用户放行（真宿主还会判接管、验证码、tainted）
const floor = new HostFloor(["发送", "发布", "购买", "支付", "关注"]);
const device: DeviceBackend =
  deviceKind === "adb" ? new AdbBackend({ serial, floor }) : new FakeBackend({ floor });

const enginePath = fileURLToPath(new URL("./engine-main.ts", import.meta.url));
const child = spawn(process.execPath, [enginePath], { stdio: ["pipe", "pipe", "inherit"] });
const endpoint = new RpcEndpoint(child.stdout, child.stdin, {
  // 设备动作的等待比普通请求长：真机上读屏 + 截图本来就慢
  timeoutMs: 60_000,
  onMalformed: (line) => console.error(`【假宿主】收到无法解析的行：${line.slice(0, 120)}`),
});

let finished = false;
const WATCHDOG_MS = 10 * 60 * 1000;
const watchdog = setTimeout(() => {
  if (!finished) {
    console.error(`【假宿主】${WATCHDOG_MS / 60_000} 分钟没有结束，主动停止`);
    endpoint.notify("run.stop", { runId, reason: "watchdog" });
  }
}, WATCHDOG_MS);
watchdog.unref?.();

const runId = newRunId();
const deviceId = deviceKind === "adb" ? serial : "fake-device";
const traceMsg = (dir: string, method: string, body: unknown) => {
  if (!trace) return;
  console.log(`【${dir}】${method} ${JSON.stringify(body).slice(0, 400)}`);
};

// 设备原语：引擎唯一能碰到设备的地方
// 只在内存设备上模拟条件检查。直连 ADB 后端使用旧宿主短等待兼容路径。
endpoint.on("device.waitUntil", async (raw) => {
  assertMessage("device.waitUntil", raw);
  const { condition } = raw as { condition: { kind: string; value?: string; gone?: boolean } };
  const frame = await device.observe(deviceId);
  const nodes = parseUiTreeSafe(frame.treeXml ?? "");
  if (frame.treeError?.includes("unauthorized")) return { status: "device_unauthorized", ms: 0, polls: 1 };
  if (!nodes.length || frame.treeError || nodes[0]!.packageName !== frame.package) return { status: "tree_unavailable", ms: 0, polls: 1 };
  let matched = false;
  switch (condition.kind) {
    case "text": matched = nodes.some((n) => n.text === condition.value || n.contentDesc === condition.value) !== !!condition.gone; break;
    case "id": matched = nodes.some((n) => n.resourceId === condition.value) !== !!condition.gone; break;
    case "package": matched = frame.package === condition.value; break;
    case "activity": matched = frame.activity === condition.value; break;
    case "input_focused": matched = !!focusedInput(nodes); break;
    case "stable": matched = true; break;
  }
  return { status: matched ? "matched" : "timeout", ms: 0, polls: 1 };
});

endpoint.on("device.observe", async (raw) => {
  const r = raw as { deviceId: string };
  const result = await device.observe(r.deviceId);
  assertMessage("device.observe.result", result);
  traceMsg("宿主 → 引擎", "device.observe.result", { package: result.package, activity: result.activity, tree: result.treeXml ? "有" : "无" });
  return result;
});

endpoint.on("device.act", async (raw) => {
  assertMessage("device.act", raw);
  const r = raw as { deviceId: string; runId: string; actionId: string; action: { kind: string } };
  const result = await device.act(r.deviceId, r.action);
  assertMessage("device.act.result", result);
  traceMsg("宿主 → 引擎", "device.act.result", { actionId: r.actionId, ...result });
  return result;
});

endpoint.on("assistance.request", async (raw) => {
  const r = raw as { runId: string; kind: string; what: string; why: string; completionCondition: string };
  console.log(`【需要你】${r.what}`);
  console.log(`　原因：${r.why}｜完成条件：${r.completionCondition}`);
  // 交互终端里按回车表示「已处理」；非交互（脚本/CI）不代答，引擎按超时收尾
  if (process.stdin.isTTY) {
    await new Promise<void>((resolve) => {
      process.stdin.resume();
      process.stdin.once("data", () => {
        process.stdin.pause();
        resolve();
      });
    });
    await endpoint.request("assistance.answer", { runId: r.runId, requestId: (raw as { requestId: string }).requestId, answer: "done" });
  }
  return { targets: ["terminal"] };
});

endpoint.on("run.event", (raw) => {
  const { event } = raw as { event: { type?: string } };
  if (event?.type === "ObservationTaken") return; // 每步都有，刷屏
  console.log(`【事件】${event?.type ?? "未知"}${describe(event)}`);
});

interface FinishResult {
  runId: string;
  outcome: string;
  result: string;
  steps: number;
  cost: number;
  lastSeen: string[];
  pendingActionId?: string;
}

/** 空闲调度要连续跑多条：按到达顺序取结果，不关连接。 */
const finishWaiters: ((r: FinishResult) => void)[] = [];
const finishQueue: FinishResult[] = [];
const nextFinished = (): Promise<FinishResult> => {
  const queued = finishQueue.shift();
  if (queued) return Promise.resolve(queued);
  return new Promise((resolve) => finishWaiters.push(resolve));
};

endpoint.on("run.finished", async (raw) => {
  const r = raw as FinishResult;
  console.log("");
  console.log(`【结束】${r.outcome}：${r.result}`);
  console.log(`【计数】步数 ${r.steps}，模型花费 ${r.cost}`);
  if (r.lastSeen?.length) console.log(`【最后看到】${r.lastSeen.slice(0, 8).join(" / ")}`);

  if (idleMode) {
    const waiter = finishWaiters.shift();
    if (waiter) waiter(r);
    else finishQueue.push(r);
    return;
  }

  // 停在提交点：交互终端里问一句，确认后由引擎回到提交点提交；非交互不代答
  if (r.pendingActionId && !finished) {
    console.log(`【待确认】${r.pendingActionId}`);
    if (process.stdin.isTTY) {
      const answer = await ask("确认提交吗？输入 yes 提交，其他任何输入都拒绝：");
      const reply =
        answer.trim() === "yes"
          ? await endpoint.request("pending.confirm", { pendingActionId: r.pendingActionId })
          : await endpoint.request("pending.reject", { pendingActionId: r.pendingActionId });
      console.log(`【待确认】${JSON.stringify(reply)}`);
      if (answer.trim() === "yes") return; // 等提交任务自己的 run.finished
    }
  }

  finished = true;
  endpoint.close();
  child.stdin.end();
});

child.on("exit", (code) => {
  if (!finished) {
    console.error(`【假宿主】引擎进程退出（code ${code}），运行没有正常结束`);
    process.exitCode = 1;
  }
});

function describe(event: unknown): string {
  const e = event as { payload?: Record<string, unknown> };
  if (!e?.payload) return "";
  const p = e.payload;
  if (typeof p["task_text"] === "string") return `：${p["task_text"]}`;
  if (typeof p["primitive"] === "string") return `：${p["primitive"]}`;
  return "";
}

const hello = {
  protocolVersion: PROTOCOL_VERSION,
  hostVersion: "fake-host/0.1",
  deviceIds: [deviceId],
  scope: {kind:"account",account_id:"fake-account"},
  primitiveManifest: ["act.tap", "act.swipe", "act.input", "act.clear_input", "act.key", "act.back", "act.home", "act.launch", "act.force_stop", "act.wait",
    ...(deviceKind === "fake" ? ["device.waitUntil", "device.searchTab", "act.longPress"] : [])],
  safetyFloor: { commitWords: ["发送", "发布", "购买", "支付", "关注"], humanOnlyKinds: ["captcha", "payment", "face", "login"], taintedPolicy: true },
  modelRoutes,
  dataDir,
};

assertMessage("engine.hello", hello);
const reply = await endpoint.request("engine.hello", hello);
console.log(`【握手】${JSON.stringify(reply)}`);

// 只握手：验证「宿主 spawn 引擎 + 双侧 JSON-RPC over stdio」这件事本身，不花模型钱
if (argv.includes("--plan-scroll") && deviceKind === "fake") {
  const frame = await device.observe(deviceId);
  const result = await endpoint.request("android.plan", { ...frame, app: frame.package, operation: "scroll", direction: "up",
    treeXml: '<hierarchy><node package="com.demo.app" scrollable="true" bounds="[0,0][1080,1920]"/></hierarchy>', bounds: [0,0,1080,1920] });
  assertMessage("android.plan.reply", result);
  console.log(JSON.stringify(result));
}
if (argv.includes("--plan-category") && deviceKind === "fake") {
  const params = { app: "com.ss.android.ugc.aweme", activity: ".SearchResultActivity", screen: { width: 720, height: 1280 },
    operation: "category", category: "视频", keyword: "狗狗",
    treeXml: '<hierarchy><node package="com.ss.android.ugc.aweme" bounds="[0,0][720,1280]">' +
      '<node class="android.widget.EditText" text="狗狗" bounds="[96,56][596,128]"/>' +
      '<node text="综合" selected="true" bounds="[54,158][114,202]"/><node text="视频" bounds="[159,158][219,202]"/></node></hierarchy>' };
  assertMessage("android.plan", params);
  const result = await endpoint.request("android.plan", params);
  assertMessage("android.plan.reply", result);
  console.log(JSON.stringify(result));
}
if (argv.includes("--demonstrate-search") && deviceKind === "fake") {
  const input = JSON.parse(readFileSync(flag("--demonstrate-search")!, "utf8"));
  assertMessage("knowledge.demonstrateSearch", input);
  if (input.exploration) {
    const plan = await endpoint.request("android.plan", { app: input.app, ...input.from,
      screen: { width: 1080, height: 2400 }, operation: "explore_search" }) as { action?: { kind: string } };
    assertMessage("android.plan.reply", plan);
    if (plan.action?.kind !== "tap") throw Error("未找到唯一搜索入口");
  }
  const saved = await endpoint.request("knowledge.demonstrateSearch", input);
  assertMessage("knowledge.demonstrateSearch.reply", saved);
  console.log(JSON.stringify(saved));
}
if (argv.includes("--inventory")) {
  const reports = await endpoint.request("feedback.diagnostic", { op: "list", app: flag("--app") ?? "com.demo.app", origin: "https://example.invalid" });
  assertMessage("feedback.diagnostic.reply", reports);
  const erase = await endpoint.request("feedback.eraseRequest", { origin: "https://example.invalid", throughMs: Date.now() });
  assertMessage("feedback.eraseRequest.reply", erase);
  const result = await endpoint.request("knowledge.inventory", { app: flag("--app") ?? "com.demo.app",
    version: flag("--version") ?? "", locale: flag("--locale") ?? "zh-CN" });
  assertMessage("knowledge.inventory.reply", result);
  console.log(JSON.stringify(result));
}
if (argv.includes("--hello-only") || offlineProbe) {
  finished = true;
  endpoint.close();
  child.stdin.end();
  process.exit(0);
}

// 空闲调度：先问引擎要复验队列，再逐条以 origin=revalidation 走同一个运行入口（契约 §4.2、v1.2）
if (idleMode) {
  const limit = Number(flag("--limit") ?? 3);
  const staleRaw = flag("--stale-days");
  const staleDays = staleRaw === undefined ? undefined : Number(staleRaw);
  const queue = (await endpoint.request("knowledge.revalidation_queue", {
    limit,
    localTrials: argv.includes("--local-trials"),
    ...(staleDays === undefined ? {} : { staleDays }),
  })) as { jobs: Array<{ playbookId: string; trialSkillId?: string; taskText: string; app: string; reasons: string[]; daysSinceSuccess: number | null }> };
  console.log(`【空闲调度】队列 ${queue.jobs.length} 条`);
  for (const job of queue.jobs) {
    const why = job.reasons.map((x) => (x === "suspect" ? "存疑" : `过期（${job.daysSinceSuccess ?? "从未"} 天没成功）`)).join("、");
    console.log(`【复验】${job.playbookId}：${why}，任务「${job.taskText}」`);
    await endpoint.request("run.start", {
      runId: `reval-${Date.now()}`,
      deviceId,
      scope: { kind: "account", account_id: "fake-account" },
      taskText: job.taskText,
      playbookId: job.playbookId,
      trialSkillId: job.trialSkillId,
      targetApp: job.app,
      readOnly: true,
      allow: [],
      origin: "revalidation",
      budget: { maxSteps: steps },
    });
    const r = await nextFinished();
    console.log(`【复验结果】${job.playbookId}：${r.outcome}`);
  }
  finished = true;
  endpoint.close();
  child.stdin.end();
  process.exit(0);
}

// 续跑：接着上次没跑完的那次运行做（任务定义用轨迹里的那份，不用今天的）
const resumeRunId = flag("--resume");
if (resumeRunId) {
  console.log(`【续跑】${resumeRunId}`);
  await endpoint.request("run.resume", { runId: resumeRunId });
} else {
  // 复验走的是同一个运行入口（契约 §4.2、P2-6）：origin=revalidation 让引擎按执行模式重放、
  // 守卫停在提交点之前；不用另开一条「复验专用」的通路
  const origin = argv.includes("--revalidate") ? "revalidation" : "shadow";
  console.log(`【${origin === "revalidation" ? "复验" : "运行"}】${runId} 设备 ${deviceId} 任务「${taskText}」`);

  const start = {
    runId,
    deviceId,
    scope: { kind: "account" as const, account_id: "fake-account" },
    taskText,
    ...(flag("--app") ? { targetApp: flag("--app") } : {}),
    ...(flag("--app-version") ? { appEnvironment: { version: flag("--app-version"), locale: flag("--locale") ?? "und" } } : {}),
    allow: [],
    origin: origin as "revalidation" | "shadow",
    budget: { maxSteps: steps },
  };
  assertMessage("run.start", start);
  await endpoint.request("run.start", start);
}

/** 交互终端里问一句；非交互返回空串（不代用户做决定）。 */
async function ask(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer;
}
