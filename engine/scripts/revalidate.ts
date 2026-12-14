/**
 * 手动触发一次空闲复验（P2-14）：把命中当前任务的**候选**流程跑一遍只读路径，结果走同一套回写。
 * 用法：node scripts/revalidate.ts <序列号> "<任务描述>" [--knowledge <目录>] [--account <账号>] [--app <包名>] [--steps N]
 *
 * 「手动触发」就是认定现在是空闲窗口：不用等宿主报窗口，也不占用户的日常计划。
 * 复验运行用 trigger=revalidation，循环会把守卫切到「停在提交点之前」，只走只读路径。
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { recordReuseOutcome } from "../src/evolution/reuse-feedback.ts";
import { IdleRevalidation, type RevalidationJob } from "../src/evolution/revalidation.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { GuardService } from "../src/governance/guard.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { TrajectoryPendingActions } from "../src/governance/pending-action.ts";
import { fillTemplate, templateOf } from "../src/knowledge/playbook.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { loadModelsConfig } from "../src/models/config.ts";
import { piClient } from "../src/models/pi-client.ts";
import { ModelPlanner } from "../src/models/planner.ts";
import { ModelRouter } from "../src/models/router.ts";
import { idFor } from "../src/execution/ids.ts";
import { runTask, type Planner, type SubgoalSpec, type TaskSpec } from "../src/execution/loop.ts";
import { PlaybookPlanner } from "../src/execution/playbook-planner.ts";
import { startNavigatorFrom } from "../src/execution/knowledge-adapters.ts";
import { readRun, TrajectoryWriter } from "../src/trajectory/writer.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const serial = argv[0];
const taskText = argv[1];
// --all：不指定任务，按知识库的复验队列（存疑 + 过期）挑；适合空闲窗口的例行复验
const all = argv.includes("--all");
if (!serial || (!taskText && !all)) {
  console.error('用法：node scripts/revalidate.ts <序列号> "<任务描述>" [--knowledge <目录>] [--account <账号>] [--app <包名>]');
  console.error("      node scripts/revalidate.ts <序列号> --all [--knowledge <目录>] [--limit N] [--stale-days D]   # 复验存疑与过期的流程");
  process.exit(1);
}
const base = new URL("../", import.meta.url).pathname;
const knowledgeDir = flag("--knowledge") ?? `${base}knowledge-dev/`;
const account = flag("--account") ?? "xhs-test";
const app = flag("--app") ?? null;
const steps = Number(flag("--steps") ?? 15);
const ROOT = `${base}trajectory-dev/`;
const SCOPE = { kind: "account", account_id: account } as const;

const knowledge = KnowledgeStore.open(knowledgeDir);
const now0 = Date.now();

/** 复验对象：`--all` 取知识库的复验队列（存疑 + 过期）；否则按给定任务找候选与存疑流程。 */
const jobs: RevalidationJob[] = [];
if (all) {
  const limit = Number(flag("--limit") ?? 3);
  // 过期阈值可调：真机验证时可以用更短的阈值，看看检测本身是否按预期挑出流程。
  // 注意 flag() 会把参数从 argv 摘掉，只能取一次
  const staleRaw = flag("--stale-days");
  const staleDays = staleRaw === undefined ? undefined : Number(staleRaw);
  if (staleDays !== undefined && !Number.isFinite(staleDays)) {
    console.error(`--stale-days 需要一个数字，收到 ${staleRaw}`);
    process.exit(1);
  }
  const due = knowledge.revalidationDue(now0, { limit, ...(staleDays === undefined ? {} : { staleDays }) });
  for (const d of due) {
    // 前置核对：页面图里没有它引用的页面，复验也跑不起来，跳过并说清楚原因
    const check = knowledge.playbookPrecondition(d.playbook);
    if (!check.ok) {
      console.log(`【复验队列】${d.playbook.id}：前置条件已失效，跳过（${check.problems.join("；")}）`);
      continue;
    }
    jobs.push({
      playbookId: d.playbook.id,
      // 占位参数只用来跑通只读路径；流程本身按 playbook 重放，不依赖具体搜什么
      taskText: fillTemplate(d.playbook.template, ["测试"]),
      app: d.playbook.app,
    });
    const why = d.reasons.map((r) => (r === "suspect" ? `存疑（窗口内失败 ${d.failures} 次）` : `过期（${d.daysSinceSuccess ?? "从未"} 天没成功）`));
    console.log(`【复验队列】${d.playbook.id}：${why.join("、")}`);
  }
  if (jobs.length === 0) {
    console.log("【复验】没有存疑或过期的流程");
    process.exit(0);
  }
} else {
  if (!taskText) {
    console.error("没有任务描述：要么给一个任务，要么用 --all 复验存疑与过期的流程");
    process.exit(1);
  }
  const suspectIds = new Set(knowledge.suspects(now0).map((p) => p.id));
  const { template } = templateOf(taskText);
  const candidates = knowledge.findPlaybooks(template, now0).filter((x) => x.state === "candidate" || suspectIds.has(x.playbook.id));
  const hits = (app ? candidates.filter((x) => x.playbook.app === app) : candidates).sort(
    (a, b) => Number(suspectIds.has(b.playbook.id)) - Number(suspectIds.has(a.playbook.id)),
  );
  if (hits.length === 0) {
    console.log(`【复验】没有候选流程可验（模板：${template}）`);
    process.exit(0);
  }
  console.log(`【复验】候选 ${hits.length} 条：${hits.map((x) => `${x.playbook.id}${suspectIds.has(x.playbook.id) ? "（存疑）" : ""}`).join("、")}`);
  for (const x of hits) jobs.push({ playbookId: x.playbook.id, taskText, ...(app ? { app } : {}) });
}

const writer = new TrajectoryWriter({ root: ROOT });
// 复验与真实运行用同一套输入能力：否则中文流程会以「输入法不对」失败，把好流程记成坏流程
const device = new AdbDevice(new ExecAdbRunner(serial), { screenshots: true, unicodeInput: "adbkeyboard", settleMs: 1200, restoreIme: true });
const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 }), device);
const model: Planner = new ModelPlanner({ router: new ModelRouter(loadModelsConfig(`${base}models.local.json`), piClient) });
const abort = new AbortController();

/** 上一次复验运行的轨迹：结果回写要用它核对，不能只凭 runner 的口头结论。 */
let lastRun: { runId: string; events: readonly unknown[] } | null = null;

const reval = new IdleRevalidation({
  // 手动触发即视为空闲：调用方已经确认现在可以占用这台设备
  windows: async () => [{ start: 0, end: Number.MAX_SAFE_INTEGER }],
  now: () => Date.now(),
  maxPerWindow: Math.min(jobs.length, 3),
  runner: async (job) => {
    const playbook = knowledge.playbook(job.playbookId);
    if (!playbook) return "fail";
    const runId = idFor("reval", Date.now(), Math.random);
    const { params } = templateOf(job.taskText);
    const jobApp = job.app ?? app ?? null;
    const follower = new PlaybookPlanner({ playbook, params, inner: model, pages: knowledge, navigator: startNavigatorFrom(knowledge) });
    const planner: Planner = {
      async next(v) {
        if (v.subgoal.id === "reset-home") return { kind: "act", action: { primitive: "act.home", channel: "L0", args: {}, target: null, targetKey: null, inverse: null } };
        if (v.subgoal.id === "reset-launch" && jobApp) return { kind: "act", action: { primitive: "act.launch", channel: "L0", args: { package: jobApp, clear_task: true }, target: null, targetKey: null, inverse: null } };
        return follower.next(v);
      },
    };
    const reset: SubgoalSpec[] = jobApp
      ? [
          { id: "reset-home", description: "回到桌面", acceptanceRules: [`前台不是 ${jobApp}`], accept: (o) => o.package !== jobApp },
          { id: "reset-launch", description: `清任务栈启动 ${jobApp}`, acceptanceRules: [`前台是 ${jobApp}`], accept: (o) => o.package === jobApp },
        ]
      : [];
    const task: TaskSpec = {
      runId,
      scope: SCOPE,
      deviceId: serial.replace(/[^A-Za-z0-9._-]/g, "_"),
      trigger: "revalidation",
      mode: "execution",
      taskText: job.taskText,
      playbookId: playbook.id,
      subgoals: [...reset, { id: "task", description: job.taskText, acceptanceRules: ["由你判断：任务要的结果已经出现在屏幕上，或已经看到并能说出要找的信息"], accept: () => false, plannerMayAccept: true }],
    };
    const result = await runTask(
      {
        writer,
        gateway,
        rulebook: new RuleBook(),
        pending: TrajectoryPendingActions.load(ROOT, writer),
        observer: device,
        planner,
        notifier: { leak: async () => true },
        now: () => Date.now(),
        newId: () => `pa-${Date.now()}`,
        autonomy: null,
        socialQuotaRemaining: 0,
        signal: abort.signal,
        pages: knowledge,
        maxStepsPerAttempt: steps,
        maxAttempts: 1,
      },
      task,
    );
    lastRun = { runId, events: readRun(ROOT, SCOPE, runId).events };
    console.log(`  复验 ${playbook.id}：${result.outcome}（直接执行 ${follower.replayed} 步${follower.deviation ? `，第 ${follower.deviation.step} 步走偏` : "，没有走偏"}）`);
    return result.outcome === "success" ? "success" : "fail";
  },
  record: (playbookId) => {
    if (!lastRun) return;
    const fb = recordReuseOutcome({ store: knowledge, events: lastRun.events as never, runId: lastRun.runId, now: Date.now() });
    console.log(`  回写 ${playbookId}：${fb.recorded === false ? `没有记录（${fb.reason}）` : `记一次${fb.recorded === "success" ? "成功" : "失败"}（${fb.reason}）`}`);
  },
});

const result = await reval.run(serial, jobs, abort.signal);
console.log(`【复验】跑了 ${result.attempted.length} 条：成功 ${result.succeeded.length}、失败 ${result.failed.length}，结束原因 ${result.stoppedBy}`);
