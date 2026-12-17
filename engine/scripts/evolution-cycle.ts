/**
 * 进化周期入口（12-15 计划 Task 5）。
 * 用法：node scripts/evolution-cycle.ts [--trajectory <目录>] [--knowledge <目录>] [--state <目录>]
 *        [--max-runs <n>] [--rebuild] [--dry-run] [--no-models] [--help]
 *
 * 默认处理开发用的 knowledge-dev / trajectory-dev / evolution-dev。
 * 一次周期：抽象入库 → 摘要快照 → 失败簇 → 提案触发 → 脱敏上报包（只写本地 outbox，不上传）。
 * --dry-run 只打印摘要，不写知识、不改提案、不入 outbox。
 */
import { join, resolve } from "node:path";
import { FileOutboxReporter } from "../src/feedback/telemetry.ts";
import { runEvolutionCycle } from "../src/evolution/cycle.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { loadModelsConfig } from "../src/models/config.ts";
import { ModelJudge } from "../src/models/judge.ts";
import { ModelFailureReviewer } from "../src/models/failure-reviewer.ts";
import { piClient } from "../src/models/pi-client.ts";
import { ModelRouter } from "../src/models/router.ts";
import { readBlob } from "../src/trajectory/writer.ts";

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(
    [
      "用法：node scripts/evolution-cycle.ts [选项]",
      "  --trajectory <目录>  轨迹目录（默认 trajectory-dev）",
      "  --knowledge <目录>   知识库目录（默认 knowledge-dev）",
      "  --state <目录>       周期状态目录（默认 evolution-dev）",
      "  --max-runs <n>       一次最多处理多少条运行",
      "  --rebuild            重建分析账本与快照（不删轨迹、知识或人工审核过的提案）",
      "  --dry-run            只打印摘要，不写知识、不改提案、不入 outbox",
      "  --no-models          不调用模型复核（规则通过的成功运行留待复核）",
    ].join("\n"),
  );
  process.exit(0);
}
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const base = new URL("../", import.meta.url).pathname;
const trajectoryRoot = resolve(base, flag("--trajectory") ?? "trajectory-dev");
const knowledgeDir = resolve(base, flag("--knowledge") ?? "knowledge-dev");
const stateDir = resolve(base, flag("--state") ?? "evolution-dev");
const maxRunsRaw = flag("--max-runs");
const maxRuns = maxRunsRaw ? Number(maxRunsRaw) : undefined;
const dryRun = argv.includes("--dry-run");
const rebuild = argv.includes("--rebuild");
const noModels = argv.includes("--no-models");

let review: ModelJudge | undefined;
let failureReviewer: ModelFailureReviewer | undefined;
if (!noModels) {
  try {
    const router = new ModelRouter(loadModelsConfig(`${base}models.local.json`), piClient);
    review = new ModelJudge(router);
    failureReviewer = new ModelFailureReviewer(router, () => (ref) => readBlob(trajectoryRoot, { kind: "account", account_id: "xhs-test" }, ref));
  } catch (e) {
    console.log(`【没有模型复核】${(e as Error).message}`);
  }
}

const store = KnowledgeStore.open(knowledgeDir);
// 外发默认关闭：只在本地 outbox 留一份脱敏包（不接真实上传通道）。
const reporter = new FileOutboxReporter({ dir: join(stateDir, "outbox"), enabled: !dryRun && !noModels });
const { report, analysis } = await runEvolutionCycle({
  trajectoryRoot,
  knowledgeDir,
  stateDir,
  now: Date.now(),
  store,
  reporter,
  dryRun,
  rebuild,
  ...(review ? { review } : {}),
  ...(failureReviewer ? { failureReviewer } : {}),
  ...(maxRuns !== undefined && Number.isFinite(maxRuns) ? { maxRuns } : {}),
});
console.log(`周期 ${report.cycleId}：处理 ${report.processed} 条，入库 ${report.admitted} 条，待复核 ${report.awaitingReview} 条，归因待研究 ${report.awaitingAttribution} 条`);
console.log(`快照：${analysis.snapshot.runs} 条运行（成功 ${analysis.snapshot.success} / 失败 ${analysis.snapshot.failure} / 中止 ${analysis.snapshot.aborted}），失败簇 ${analysis.failureClusters.length} 个，新建提案 ${report.proposalsCreated} 条，上报包 ${report.reportQueued ? "已写 outbox" : "未写"}`);
for (const w of report.warnings) console.log(`警告：${w}`);
