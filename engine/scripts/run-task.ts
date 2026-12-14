/**
 * 自由任务：只给一句任务描述，由模型规划方自己完成并自报完成（没有规则验收）。
 * 先用写死的脚本做环境重置（回桌面、清任务栈启动指定 app），再把任务交给模型。
 * 自报完成记为 self_reported，不等于真实完成；先只在只读、可回退的任务上试。
 *
 * 遇到验证码、输入法等需要人处理的情况，会在终端里提示，人处理完按回车继续（输入 c 回车取消）；
 * 加 --no-human 则不接人工通道，直接以 assistance_unavailable 结束。
 * 命中同一任务模板的 playbook 时，按 playbook 直接执行、不调用模型，走偏或走完后交给模型；加 --no-playbook 则不用。
 *
 * 接了人工通道时，请人示范（知识求助）期间会录下人点了什么、输入了什么（无障碍事件流）。
 * --teach：不让模型尝试，直接请人示范；--replay-demo <运行ID>：按那次运行里的人工示范自己复跑一遍（任务描述取自那次运行）。
 *
 * 用法：node scripts/run-task.ts <序列号> "<任务描述>" [--app <包名>] [--steps <每次尝试最多几步>] [--no-human] [--no-playbook] [--knowledge <目录>] [--teach] [--replay-demo <运行ID>] [--account <测试账号>] [--no-adbkeyboard]
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { ADB_KEYBOARD_IME } from "../src/device/adb-device.ts";
import { DeviceHealth } from "../src/device/health.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { newPendingActionId, newRunId } from "../src/execution/ids.ts";
import { runTask, type LoopDeps, type Planner, type PlannedAction, type SubgoalSpec, type TaskSpec } from "../src/execution/loop.ts";
import { TerminalHumanChannel } from "../src/execution/terminal-human.ts";
import { PlaybookPlanner } from "../src/execution/playbook-planner.ts";
import { startNavigatorFrom } from "../src/execution/knowledge-adapters.ts";
import { DemoReplayPlanner } from "../src/execution/demo-replay-planner.ts";
import { AdbDemoRecorder } from "../src/device/demonstration.ts";
import type { DemoStep } from "../src/execution/loop.ts";
import { templateOf } from "../src/knowledge/playbook.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { recordReuseOutcome } from "../src/evolution/reuse-feedback.ts";
import { PrimitiveManifest } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";
import { loadRuleBook } from "../src/governance/leak.ts";
import { TrajectoryPendingActions } from "../src/governance/pending-action.ts";
import { resolveModelsConfig } from "../src/models/config.ts";
import { piClient } from "../src/models/pi-client.ts";
import { ModelPlanner } from "../src/models/planner.ts";
import { ModelRouter } from "../src/models/router.ts";
import { readRun, TrajectoryWriter } from "../src/trajectory/writer.ts";
import { recoverRun, sweepUnfinished, type SweptRun } from "../src/execution/recovery.ts";
import { criteriaFor } from "../src/execution/completion-criteria.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1] ?? null;
  argv.splice(i, 2);
  return v;
};
const noHuman = argv.includes("--no-human");
if (noHuman) argv.splice(argv.indexOf("--no-human"), 1);
const noPlaybook = argv.includes("--no-playbook");
if (noPlaybook) argv.splice(argv.indexOf("--no-playbook"), 1);
const app = flag("--app");
/** 轨迹所属测试账号（默认 xhs-test）。 */
const account = flag("--account") ?? "xhs-test";
/** 设备没装 ADBKeyBoard 或用户不同意改输入法：不切、不自动切回，中文输入直接失败。 */
const noAdbKeyboard = argv.includes("--no-adbkeyboard");
if (noAdbKeyboard) argv.splice(argv.indexOf("--no-adbkeyboard"), 1);
const replayDemo = flag("--replay-demo");
const teach = argv.includes("--teach");
/** 做不下去时不请人示范（录制失败轨迹用）；安全关口和提交前的确认照常问人。 */
const noTeachHelp = argv.includes("--no-demo-help");
if (noTeachHelp) argv.splice(argv.indexOf("--no-demo-help"), 1);
if (teach) argv.splice(argv.indexOf("--teach"), 1);
/** 知识库目录（默认 knowledge-dev）；做实验时指向副本，避免污染正式数据。 */
const knowledgeDir = flag("--knowledge") ?? new URL("../knowledge-dev/", import.meta.url).pathname;
/** 显式续跑某一次未完成的运行（跳过「停摆多久」的自动清理保护）。 */
const resumeRunId = flag("--resume") ?? null;
const steps = Number(flag("--steps") ?? 15);
const [serial, givenText] = argv;
/** 复跑：任务描述与示范步骤取自那次运行。 */
const demo = replayDemo ? loadDemo(replayDemo) : null;
const taskText = demo?.taskText ?? givenText;
if (!serial || !taskText) {
  console.error('用法：node scripts/run-task.ts <序列号> "<任务描述>" [--app <包名>] [--steps <每次尝试最多几步>]');
  process.exit(2);
}

const ROOT = new URL("../trajectory-dev/", import.meta.url).pathname;

function loadDemo(runId: string): { taskText: string; steps: DemoStep[] } {
  const events = readRun(new URL("../trajectory-dev/", import.meta.url).pathname, { kind: "account", account_id: account }, runId).events;
  const started = events.find((e) => e.type === "RunStarted");
  if (!started || started.type !== "RunStarted") throw new Error(`找不到运行 ${runId}`);
  const steps: DemoStep[] = events.flatMap((e) =>
    e.type === "HumanActionObserved" ? [{ kind: e.payload.kind, text: e.payload.text, desc: e.payload.desc, className: e.payload.class_name, activity: e.payload.activity, at: e.payload.at }] : [],
  );
  if (steps.length === 0) throw new Error(`运行 ${runId} 里没有录到人工示范的动作`);
  return { taskText: String(started.payload.task_text), steps };
}
const SCOPE = { kind: "account", account_id: account } as const;

// 模型路由：宿主注入优先（P1-15）；没注入时读本地配置，仅供开发与评测
const modelsJson = flag("--models-json");
let routes: ReturnType<typeof resolveModelsConfig>;
try {
  routes = modelsJson
    ? resolveModelsConfig({ injected: JSON.parse(modelsJson) })
    : resolveModelsConfig({ fallbackFile: new URL("../models.local.json", import.meta.url).pathname });
} catch (e) {
  console.log(`【模型路由】${(e as Error).message}`);
  process.exit(2);
}

// 先把命令行与模型配置都验完，再碰设备：配置错误时不应该已经改过手机的设置
const device = new AdbDevice(new ExecAdbRunner(serial), noAdbKeyboard ? { screenshots: true, unicodeInput: "none", settleMs: 1200 } : { screenshots: true, unicodeInput: "adbkeyboard", settleMs: 1200, restoreIme: true });
const writer = new TrajectoryWriter({ root: ROOT });
const { rulebook } = loadRuleBook(ROOT);
const gateway = new PrimitiveGateway(new GuardService({ rulebook, manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 }), device);

// 设备健康检查（P2-15）：断连、锁屏、输入法不对都在这里明确说出来，
// 不再出现「0 次模型调用、0 个动作」的空跑——那看起来像任务失败，其实手机没连上。
const adbRunner = new ExecAdbRunner(serial);
const health = await new DeviceHealth({
  adb: adbRunner,
  app: app ?? null,
  needAdbKeyboard: !noAdbKeyboard,
  ...(noAdbKeyboard
    ? {}
    : {
        restoreIme: async () => {
          const r = await adbRunner.run(["shell", "ime", "set", ADB_KEYBOARD_IME]);
          return r.code === 0;
        },
      }),
}).ensure();
if (health.repaired.length > 0) console.log(`【设备】已自动修复：${health.repaired.join("、")}`);
if (!health.ok) {
  for (const c of health.checks) if (!c.ok) console.log(`【设备】${c.detail}`);
  process.exit(2);
}

// 上次没有正常结束的运行（被 Ctrl-C、崩溃、断开）：先标为中断，能结束的直接结束；
// 需要补偿的，用当前连接的设备恢复（补偿经网关审查），之后结束并告知
// 需要接上设备才能处理的运行先收集起来：等任务定义与依赖就绪后再恢复，
// 可续做的要真的续做（P1-3），不能像以前那样一律「结束并告知」。
const recoverable: SweptRun[] = [];
for (const r of sweepUnfinished(ROOT, writer, { now: Date.now() })) {
  if (r.result === "aborted") {
    console.log(`【清理】运行 ${r.runId} 没有正常结束，已标为中断并结束`);
    continue;
  }
  const deviceId = serial.replace(/[^A-Za-z0-9._-]/g, "_");
  if (r.deviceId !== deviceId || r.scope.kind !== "account" || r.scope.account_id !== account) {
    console.log(`【恢复】运行 ${r.runId} 属于设备 ${r.deviceId ?? "未知"}，不在这台设备上恢复，留待接上那台设备时处理`);
    continue;
  }
  recoverable.push(r);
}

// Ctrl-C：第一次在下一步开始前停下（先补偿再结束），第二次强制退出
const abort = new AbortController();
process.on("SIGINT", () => {
  if (abort.signal.aborted) process.exit(130);
  abort.abort();
  console.log("\n正在停止：会在下一步开始前停下，先补偿再结束；再按一次 Ctrl-C 强制退出。");
});
const model = new ModelPlanner({ router: new ModelRouter(routes, piClient) });

const act = (primitive: string, args: Record<string, unknown> = {}): PlannedAction => ({ primitive, channel: "L0", args, target: null, targetKey: null, inverse: null });

// 召回 playbook：同一任务模板、同一个 app，可信的优先
const knowledge = KnowledgeStore.open(knowledgeDir);
const { template, params } = templateOf(taskText);
const hit =
  noPlaybook || demo
    ? undefined
    : knowledge
        .findPlaybooks(template, Date.now())
        // 前置核对：页面图里已经没有它引用的页面，就不要硬重放
        .filter((x) => {
          const check = knowledge.playbookPrecondition(x.playbook);
          if (!check.ok) console.log(`【playbook】跳过 ${x.playbook.id}：${check.problems.join("；")}`);
          return check.ok;
        })
        .find((x) => !app || x.playbook.app === app);
const replayer = demo ? new DemoReplayPlanner({ steps: demo.steps, inner: model, applies: (id) => id.startsWith("task") }) : null;
if (demo) console.log(`【示范复跑】按运行 ${replayDemo} 的人工示范复跑 ${demo.steps.length} 步：${demo.steps.map((x) => (x.kind === "tap" ? `点「${x.text || x.desc}」` : `输入「${x.text}」`)).join(" → ")}`);
const follower = hit ? new PlaybookPlanner({
          playbook: hit.playbook,
          params,
          inner: model,
          pages: knowledge,
          navigator: startNavigatorFrom(knowledge),
          applies: (id) => id.startsWith("task"),
        }) : null;
console.log(hit ? `【playbook】命中 ${hit.playbook.id}（${hit.state === "trusted" ? "可信" : "候选"}，${hit.playbook.steps.length} 步）` : `【playbook】没有命中（模板：${template}）`);

/** 环境重置固定用脚本；任务本身交给 playbook 或模型。 */
const planner: Planner = {
  async next(v) {
    if (v.subgoal.id === "reset-home") return { kind: "act", action: act("act.home") };
    if (v.subgoal.id === "reset-launch") return { kind: "act", action: act("act.launch", { package: app, clear_task: true }) };
    return (replayer ?? follower ?? model).next(v);
  },
};

const reset: SubgoalSpec[] = app
  ? [
      { id: "reset-home", description: "回到桌面", acceptanceRules: [`前台不是 ${app}`], accept: (o) => o.package !== app },
      { id: "reset-launch", description: `清任务栈启动 ${app}`, acceptanceRules: [`前台是 ${app}`], accept: (o) => o.package === app },
    ]
  : [];

const criteria = criteriaFor(taskText);
if (criteria.kinds.length) console.log(`【完成标准】任务类型：${criteria.kinds.join("、")}`);
const runId = newRunId();
const task: TaskSpec = {
  runId,
  scope: SCOPE,
  deviceId: serial.replace(/[^A-Za-z0-9._-]/g, "_"),
  trigger: "user",
  // 命中可信 playbook 用执行模式，否则学习模式（方案第 6 节）
  mode: hit?.state === "trusted" ? "execution" : "learning",
  taskText,
  playbookId: hit?.playbook.id ?? null,
  demonstrationRunId: replayDemo ?? null,
  subgoals: [
    ...reset,
    // 没有可写成规则的完成标志：允许规划方自报完成
    // --teach：任务子目标不让模型尝试，直接请人示范（环境重置照常由脚本做）
    // 按任务定完成标准：展示给规划方，自报完成时按轨迹核对（真机上的假成功：只数最后一屏、没加购就报空、没进入口拿横幅交差）
    { id: "task", description: taskText, acceptanceRules: ["由你判断：任务要的结果已经出现在屏幕上，或已经看到并能说出要找的信息", ...criteria.rules], accept: () => false, plannerMayAccept: true, checkClaim: criteria.check, rememberScreens: criteria.rememberScreens, ...(teach ? { maxAttempts: 0 } : {}) },
  ],
};

const loopDeps: LoopDeps = {
  writer,
  gateway,
  rulebook,
  pending: TrajectoryPendingActions.load(ROOT, writer),
  observer: device,
  planner,
  notifier: {
    async leak(n) {
      console.log(`【漏拦通知】${n.what}，对象：${n.target ?? "未知"}`);
      return true;
    },
  },
  now: () => Date.now(),
  newId: () => `pa-${Date.now()}`,
  autonomy: null,
  socialQuotaRemaining: 0,
  signal: abort.signal,
  pages: knowledge,
  appProfile: knowledge,
  maxStepsPerAttempt: steps,
  maxAttempts: 2,
  ...(noTeachHelp ? { knowledgeHelp: false } : {}),
  ...(noHuman || !app ? {} : { demoRecorder: new AdbDemoRecorder({ serial, adb: new ExecAdbRunner(serial), app }) }),
  ...(noHuman ? {} : { human: new TerminalHumanChannel({ signal: abort.signal }) }),
};

// 断点续跑（D-12、P1-3）：同一台设备、同一个任务的未完成运行，用**当时**的任务定义续做；
// 任务对不上的只结束并告知——不能拿今天的任务去续昨天的运行。
if (resumeRunId) {
  // 用户点名续跑：只处理这一次，跳过停摆时长判断（那是给自动清理用的保护）
  const prior = readRun(ROOT, SCOPE, resumeRunId).events;
  const st = prior.find((e) => e.type === "RunStarted");
  const storedText = st && st.type === "RunStarted" ? String(st.payload.task_text) : "";
  if (storedText.trim() !== taskText.trim()) {
    console.log(`【续跑】运行 ${resumeRunId} 的任务与当前任务不同，拒绝续跑`);
  } else {
    const rec = await recoverRun({ root: ROOT, writer, gateway, observer: device, pending: TrajectoryPendingActions.load(ROOT, writer), now: () => Date.now(), pages: knowledge }, SCOPE, resumeRunId, { task: { ...task, runId: resumeRunId, taskText: storedText }, loop: loopDeps });
    console.log(rec ? `【续跑】运行 ${resumeRunId}：${rec.outcome === "resumed" ? `已续做（${rec.resumed?.outcome ?? "未知"}）` : rec.outcome}` : `【续跑】运行 ${resumeRunId} 已经结束，不需要续做`);
  }
  // 显式续跑是「把那次运行收尾」，收完就退出，不再接着开新运行
  process.exit(0);
}
for (const r of (resumeRunId ? [] : recoverable)) {
  const prior = readRun(ROOT, SCOPE, r.runId).events;
  const st = prior.find((e) => e.type === "RunStarted");
  const storedText = st && st.type === "RunStarted" ? String(st.payload.task_text) : "";
  const sameTask = storedText.trim() === taskText.trim();
  const rec = await recoverRun(
    { root: ROOT, writer, gateway, observer: device, pending: TrajectoryPendingActions.load(ROOT, writer), now: () => Date.now(), pages: knowledge },
    SCOPE,
    r.runId,
    sameTask ? { task: { ...task, runId: r.runId, taskText: storedText }, loop: loopDeps } : undefined,
  );
  if (!rec) continue;
  const failed = rec.compensationFailed.length ? `，其中 ${rec.compensationFailed.length} 个补偿失败，请人工检查` : "";
  const what = rec.outcome === "resumed" ? `已续做（${rec.resumed?.outcome ?? "未知"}）` : rec.outcome === "returned_pending" ? "待确认动作已退回" : "已结束";
  console.log(`【恢复】运行 ${r.runId}：补偿 ${rec.plan.compensations.length} 个动作${failed}；${what}${sameTask ? "" : "（任务与当前不同，未续做）"}${rec.acceptedSubgoals.length ? `；中断前已完成：${rec.acceptedSubgoals.join("、")}` : ""}`);
}

const started = Date.now();
const result = await runTask(loopDeps, task);

const { events } = readRun(ROOT, SCOPE, runId);
for (const e of events) {
  if (e.type === "ModelCalled") console.log(`[${e.payload.latency_ms}ms] ${e.payload.output.replace(/\s+/g, " ").slice(0, 240)}`);
  if (e.type === "GuardDecided" && e.payload.verdict !== "allow") console.log(`  守卫：${e.payload.verdict} ${e.payload.matched_rules.join(",")}`);
}
const calls = events.filter((e) => e.type === "ModelCalled").length;
const actions = events.filter((e) => e.type === "ActionExecuted").length;
if (replayer) console.log(`【示范复跑】照做 ${replayer.replayed} 步${replayer.deviation ? `；第 ${replayer.deviation.step} 步走偏：${replayer.deviation.reason}` : "；没有走偏"}`);
if (follower) console.log(`【playbook】直接执行 ${follower.replayed} 步${follower.deviation ? `；第 ${follower.deviation.step} 步走偏：${follower.deviation.reason}` : "；没有走偏"}`);
console.log(JSON.stringify({ result, seconds: Math.round((Date.now() - started) / 1000), modelCalls: calls, actions }, null, 2));
console.log(`轨迹：${ROOT}account/${SCOPE.account_id}/runs/${runId}/events.jsonl`);

// 复用回写：命中流程的执行模式运行结束后，把这次对流程的结果记进知识库。
// 没有这一步，可信流程会一直停在晋升时的分数——成功不加样本、失败不扣分，流程失效也看不出来。
// 只回写本次运行；后面的提交是另一次运行（runId-submit），不重复计数。
const feedback = recordReuseOutcome({ store: knowledge, events, runId, now: Date.now() });
console.log(
  feedback.recorded === false
    ? `【回写】没有记录：${feedback.reason}`
    : `【回写】记一次${feedback.recorded === "success" ? "成功" : "失败"}（${feedback.playbookId}）：${feedback.reason}`,
);

// 停在提交点（守卫把发布、发送等对外动作转成了待确认动作）：在终端里给用户看要提交的内容，确认后立即在原来的提交点提交。
// 提交前会再从屏幕上取出内容核对，与确认的不一致就不提交、退回待确认。加 --no-human 时不问，留着待确认。
if (result.reason === "awaiting_confirmation" && result.pendingActionId && !noHuman) {
  const pending = TrajectoryPendingActions.load(ROOT, writer);
  const pa = pending.get(result.pendingActionId)!;
  const req = readRun(ROOT, SCOPE, runId).events.find((e) => e.event_id === pa.causationEventId);
  console.log(`\n【待确认】${pa.category}：${pa.primitive}，位置 ${pa.intent.location}`);
  console.log(`要提交的内容（屏幕上的输入框）：\n----\n${pa.intent.content}\n----`);
  console.log("请同时看一眼手机屏幕。输入 yes 回车立即提交；其他任何输入都不提交（记为拒绝）。");
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("> ")).trim();
  rl.close();
  const approval = { by: "user" as const, at: new Date().toISOString() };
  if (answer !== "yes" || !req || req.type !== "ActionRequested") {
    pa.reject(approval, Date.now());
    pending.save(pa);
    console.log("【待确认】已拒绝，没有提交。");
  } else {
    pa.confirm(approval, pa.intentHash, Date.now());
    pending.save(pa);
    const { submissionTask } = await import("../src/execution/submission.ts");
    const sub = submissionTask(pa, { primitive: req.payload.primitive, args: req.payload.args, target: req.payload.target }, { runId: `${runId}-submit`, scope: SCOPE, deviceId: task.deviceId ?? serial });
    const r = await runTask(
      { writer, gateway, rulebook, pending, observer: device, planner: sub.planner, notifier: { async leak(n) { console.log(`【漏拦通知】${n.what}`); return true; } }, now: () => Date.now(), newId: () => `pa-${Date.now()}`, autonomy: null, socialQuotaRemaining: 0 },
      sub.task,
    );
    console.log(`【提交】${r.reason === "submitted" ? "已提交" : `没有提交（${r.reason}）`}，轨迹：${ROOT}account/${SCOPE.account_id}/runs/${runId}-submit/events.jsonl`);
  }
}
