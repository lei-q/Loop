/**
 * 真机完整运行循环：在小红书搜索框输入关键词，点“搜索”，停在搜索结果页。
 * 链路：runTask → 原语网关（守卫）→ AdbDevice → 轨迹。
 * 规划方默认是写死的脚本；加 --model 时任务子目标改用模型规划方（读取项目根下的 models.local.json），
 * 回桌面、清任务栈启动这两个环境重置子目标仍用脚本。
 * 子目标的验收仍是规则，两种规划方可以直接对比。
 * 不涉及任何提交点；只在用户指定的测试机上运行。
 *
 * 用法：node scripts/run-xhs-search.ts <序列号> [关键词] [--model]
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { runTask, type Planner, type PlannedAction, type TaskSpec } from "../src/execution/loop.ts";
import { Run } from "../src/execution/run.ts";
import { PrimitiveManifest } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";
import { loadRuleBook } from "../src/governance/leak.ts";
import { TrajectoryPendingActions } from "../src/governance/pending-action.ts";
import { readRun, TrajectoryWriter } from "../src/trajectory/writer.ts";
import { recoverRun, sweepUnfinished } from "../src/execution/recovery.ts";
import { loadModelsConfig } from "../src/models/config.ts";
import { piClient } from "../src/models/pi-client.ts";
import { ModelPlanner } from "../src/models/planner.ts";
import { ModelRouter } from "../src/models/router.ts";

const useModel = process.argv.includes("--model");
const [serial, keyword = "露营装备"] = process.argv.slice(2).filter((a) => a !== "--model");
if (!serial) {
  console.error("用法：node scripts/run-xhs-search.ts <序列号> [关键词] [--model]");
  process.exit(2);
}

const ROOT = new URL("../trajectory-dev/", import.meta.url).pathname;
const SCOPE = { kind: "account", account_id: "xhs-test" } as const;
const XHS = "com.xingin.xhs";

const device = new AdbDevice(new ExecAdbRunner(serial), { screenshots: true, unicodeInput: "adbkeyboard", settleMs: 1200, restoreIme: true });
const writer = new TrajectoryWriter({ root: ROOT });
const { rulebook } = loadRuleBook(ROOT);
const gateway = new PrimitiveGateway(new GuardService({ rulebook, manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 }), device);

// 上次没有正常结束的运行（被 Ctrl-C、崩溃、断开）：先标为中断，能结束的直接结束；
// 需要补偿的，用当前连接的设备恢复（补偿经网关审查），之后结束并告知
for (const r of sweepUnfinished(ROOT, writer, { now: Date.now() })) {
  if (r.result === "aborted") {
    console.log(`【清理】运行 ${r.runId} 没有正常结束，已标为中断并结束`);
    continue;
  }
  const rec = await recoverRun({ root: ROOT, writer, gateway, observer: device, pending: TrajectoryPendingActions.load(ROOT, writer), now: () => Date.now() }, SCOPE, r.runId);
  if (rec) {
    const failed = rec.compensationFailed.length ? `，其中 ${rec.compensationFailed.length} 个补偿失败，请人工检查` : "";
    console.log(`【恢复】运行 ${r.runId}：补偿 ${rec.plan.compensations.length} 个动作${failed}；${rec.outcome === "returned_pending" ? "待确认动作已退回" : "已结束"}${rec.acceptedSubgoals.length ? `；中断前已完成：${rec.acceptedSubgoals.join("、")}` : ""}`);
  }
}

// Ctrl-C：第一次在下一步开始前停下（先补偿再结束），第二次强制退出
const abort = new AbortController();
process.on("SIGINT", () => {
  if (abort.signal.aborted) process.exit(130);
  abort.abort();
  console.log("\n正在停止：会在下一步开始前停下，先补偿再结束；再按一次 Ctrl-C 强制退出。");
});

const act = (primitive: string, args: Record<string, unknown> = {}, target: PlannedAction["target"] = null): PlannedAction => ({
  primitive,
  channel: target ? "L1" : "L0",
  args,
  target,
  targetKey: null,
  inverse: null,
});
const onSearchPage = (a: string | null) => (a ?? "").includes("GlobalSearchActivity");

/** 搜索结果页：搜索栏显示关键词（不在编辑状态），下面有“全部 / 用户 / 商品”分类标签。搜索页的历史记录里也可能有关键词，但没有这排标签。 */
const onResultsPage = (o: { activity: string | null; inputFocused: boolean; texts: string[] }) =>
  onSearchPage(o.activity) && !o.inputFocused && o.texts.includes(keyword) && ["全部", "用户", "商品"].every((t) => o.texts.includes(t));

const cleared = new Set<string>();
const typed = new Set<string>();
/** 写死的规划：按当前画面决定下一步（不依赖子目标拆分到哪一步）。 */
const scripted: Planner = {
  async next(v) {
    const o = v.observation;
    switch (v.subgoal.id) {
      // 先回到桌面，再从桌面启动 app：经 act.launch 到达的页面会被学成首页
      case "leave-app":
        return { kind: "act", action: act("act.home") };
      case "open-app":
        return { kind: "act", action: act("act.launch", { package: XHS, clear_task: true }) };
      case "search": {
        if (o.package !== XHS) return { kind: "act", action: act("act.launch", { package: XHS }) };
        if (!onSearchPage(o.activity)) return { kind: "act", action: act("act.tap", {}, { content_desc: "搜索" }) };
        if (!o.inputFocused) return { kind: "subgoal_failed", reason: "在搜索页但输入框没有获得焦点" };
        const key = `${v.subgoal.id}#${v.attempt}`;
        if (o.composerText === keyword) return { kind: "act", action: act("act.tap", {}, { text: "搜索" }) };
        // 清空一次后文字不变，说明它多半是占位提示：直接输入，输入后占位提示会消失
        if (o.composerText && !cleared.has(key)) {
          cleared.add(key);
          return { kind: "act", action: act("act.clear_input") };
        }
        if (typed.has(key)) return { kind: "subgoal_failed", reason: `输入后内容是 ${JSON.stringify(o.composerText)}，与关键词不一致` };
        typed.add(key);
        return { kind: "act", action: act("act.input", { text: keyword }) };
      }
    }
    return { kind: "give_up", reason: `不认识的子目标 ${v.subgoal.id}` };
  },
};

const modelPlanner = useModel ? new ModelPlanner({ router: new ModelRouter(loadModelsConfig(new URL("../models.local.json", import.meta.url).pathname), piClient) }) : null;
/** 环境重置（回桌面、清任务栈启动）是固定步骤，始终用写死的脚本；模型只负责任务子目标。 */
const RESET = new Set(["leave-app", "open-app"]);
const planner: Planner = modelPlanner ? { next: (v) => (RESET.has(v.subgoal.id) ? scripted.next(v) : modelPlanner.next(v)) } : scripted;

const runId = `xhs-search-${useModel ? "model-" : ""}${Date.now()}`;
const task: TaskSpec = {
  runId,
  scope: SCOPE,
  deviceId: serial.replace(/[^A-Za-z0-9._-]/g, "_"),
  trigger: "user",
  mode: "learning",
  taskText: `在小红书搜索“${keyword}”，停在搜索结果页`,
  subgoals: [
    { id: "leave-app", description: "回到桌面", acceptanceRules: ["前台不是小红书"], accept: (o) => o.package !== XHS },
    { id: "open-app", description: "从桌面启动小红书", acceptanceRules: ["在小红书首页"], accept: (o) => o.package === XHS && (o.activity ?? "").includes("IndexActivity") },
    // 完成标志写结果，不写中间状态：怎么到达结果页（输入后点搜索、点历史记录、点推荐词）都算完成
    { id: "search", description: `搜索“${keyword}”，到达搜索结果页`, acceptanceRules: ["在搜索结果页", "搜索栏显示关键词"], accept: onResultsPage },
  ],
};

const started = Date.now();
const result = await runTask(
  {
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
    maxStepsPerAttempt: 8,
    navigation: { deepLinkFor: () => null, pathFromHome: () => null },
  },
  task,
);

const { events, corruptLines } = readRun(ROOT, SCOPE, runId);
const counts: Record<string, number> = {};
for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;
const frames = events.filter((e) => e.type === "ObservationTaken" && e.payload.frame).length;
const trees = events.filter((e) => e.type === "ObservationTaken" && e.payload.tree).length;
const calls = events.filter((e) => e.type === "ModelCalled");
const modelUse = calls.reduce(
  (a, e) => (e.type === "ModelCalled" ? { calls: a.calls + 1, input: a.input + e.payload.tokens.input, output: a.output + e.payload.tokens.output, cost: a.cost + e.payload.cost, ms: a.ms + e.payload.latency_ms } : a),
  { calls: 0, input: 0, output: 0, cost: 0, ms: 0 },
);
for (const e of calls) if (e.type === "ModelCalled") console.log(`[${e.subgoal_id}] ${e.payload.latency_ms}ms ${e.payload.output.replace(/\s+/g, " ").slice(0, 200)}`);
console.log(JSON.stringify({ planner: useModel ? "model" : "scripted", modelUse, result, seconds: Math.round((Date.now() - started) / 1000), events: events.length, corruptLines, counts, observationsWithFrame: frames, observationsWithTree: trees }, null, 2));
console.log(`重建：${Run.fromEvents(events).status}`);
console.log(`轨迹：${ROOT}account/${SCOPE.account_id}/runs/${runId}/events.jsonl`);
