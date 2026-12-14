/**
 * 对真机轨迹做一次抽象入库，并打印学到的页面图与流程状态。
 * 用法：node scripts/evolve.ts [--knowledge <目录>] [--trajectory <目录>] [--ledger <文件>] [--account <账号>] ["<任务模板>"]
 *
 * 默认处理开发用的 knowledge-dev / trajectory-dev；做隔离实验时三个参数一起指向实验目录，
 * 避免污染正式数据，也避免读到别的实验的轨迹（处理账本决定哪些运行算「已处理」）。
 * 末尾给一个任务模板时，额外打印这个模板下各条流程的步数、置信度与状态。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseUiTree, skeletonSketch } from "../src/device/ui-tree.ts";
import { abstractAll, ProcessedLedger } from "../src/evolution/evolver.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { templateOf } from "../src/knowledge/playbook.ts";
import { Confidence } from "../src/shared/confidence.ts";
import { loadModelsConfig } from "../src/models/config.ts";
import { ModelJudge } from "../src/models/judge.ts";
import { ModelFailureReviewer } from "../src/models/failure-reviewer.ts";
import { readBlob } from "../src/trajectory/writer.ts";
import { piClient } from "../src/models/pi-client.ts";
import { ModelRouter } from "../src/models/router.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const base = new URL("../", import.meta.url).pathname;
const knowledgeDir = resolve(base, flag("--knowledge") ?? "knowledge-dev");
const trajectoryDir = resolve(base, flag("--trajectory") ?? "trajectory-dev");
const ledgerFile = resolve(base, flag("--ledger") ?? "evolution-dev/processed.json");
const account = flag("--account") ?? "xhs-test";
// 位置参数是任务模板，要在取完所有开关之后再找，否则会把开关的路径当成模板
const template = argv.find((a) => !a.startsWith("--")) ?? null;
const store = KnowledgeStore.open(knowledgeDir);
console.log(`【知识库】${knowledgeDir}\n【轨迹】${trajectoryDir}\n【账本】${ledgerFile}`);

// 双重裁判的模型复核：没有配置时不入库（规则通过的运行留待以后复核）
let review: ModelJudge | undefined;
let failureReviewer: ModelFailureReviewer | undefined;
try {
  const router = new ModelRouter(loadModelsConfig(`${base}models.local.json`), piClient);
  review = new ModelJudge(router);
  failureReviewer = new ModelFailureReviewer(router, () => (ref) => readBlob(trajectoryDir, { kind: "account", account_id: account }, ref));
} catch (e) {
  console.log(`【没有模型复核】${(e as Error).message}；本次只做规则验收，不入库。`);
}

const now = Date.now();
const reports = await abstractAll({
  ...(review ? { review } : {}),
  ...(failureReviewer ? { failureReviewer } : {}),
  trajectoryRoot: trajectoryDir,
  store,
  ledger: ProcessedLedger.open(ledgerFile),
  // 旧轨迹没有记录骨架摘要：从控件树原件重新计算
  sketchFor: (scope) => (o) => {
    if (!o.payload.tree) return undefined;
    const dir = join(trajectoryDir, scope.kind === "account" ? join("account", scope.account_id) : "user", "blobs");
    return skeletonSketch(parseUiTree(readFileSync(join(dir, `${o.payload.tree.sha256}.xml`), "utf8")));
  },
  now,
});
for (const r of reports) {
  const status = r.awaitingReview ? "规则通过，等待模型复核" : r.judgment.admit ? "入库" : "不入库";
  const why = [...r.judgment.rule.reasons, ...(r.judgment.model ? [`裁判：${r.judgment.model.pass ? "通过" : "不通过"}，${r.judgment.model.reason}`] : [])];
  const self = r.judgment.selfReported.length ? `；自报完成：${r.judgment.selfReported.join("、")}` : "";
  const a = r.judgment.assistance;
  const assist = a.knowledge || a.security ? `；人工协助：示范 ${a.knowledge} 次、关口 ${a.security} 次${a.knowledge ? "（知识来源标为人工示范）" : ""}` : "";
  if (r.attribution) console.log(`  失败归因：${r.attribution.primary}（${r.attribution.by === "rule" ? "规则" : "模型"}${r.attribution.excluded ? "，不计入能力统计" : ""}）${r.attribution.reason.slice(0, 80)}`);
  console.log(`${r.runId}：${status}${why.length ? `（${why.join("；")}）` : ""}${self}${assist}`);
  if (r.playbook) console.log(`  playbook：${JSON.stringify(r.playbook)}`);
  for (const a of r.admitted) console.log(`  ${a.app}：新节点 ${a.admitted.nodes}，新边 ${a.admitted.edges}，结果 ${a.admitted.outcomes}`);
  for (const d of r.dropped) console.log(`  丢弃 ${d.actionEventId.slice(-6)}：${d.reason}`);
}

const reopened = KnowledgeStore.open(knowledgeDir);
for (const app of ["com.xingin.xhs", "com.sankuai.meituan"]) {
  const g = reopened.graph(app);
  if (!g) continue;
  const snap = g.toSnapshot();
  console.log(`\n${app}：${snap.nodes.length} 个节点，${snap.edges.length} 条边`);
  for (const n of snap.nodes) console.log(`  节点 ${n.id} ${n.name}${n.isHome ? "（首页）" : ""} 指纹 ${n.fingerprints.join(",")}`);
  const name = (id: string) => snap.nodes.find((n) => n.id === id)?.name ?? id;
  for (const e of snap.edges) {
    const t = e.action.target ? JSON.stringify(e.action.target) : JSON.stringify(e.action.args);
    console.log(`  边 ${name(e.from)} --${e.action.primitive} ${t}--> ${name(e.to)}  成功 ${e.outcomes.filter((o) => o.success).length} 次，状态 ${g.edgeState(e.id, Date.now())}`);
  }
  if (template) {
    for (const { playbook: pb, state } of reopened.findPlaybooks(templateOf(template).template, now)) {
      const c = new Confidence(pb.outcomes);
      console.log(`  流程 ${pb.id}：${pb.steps.length} 步，${state}，分数 ${c.score(now).toFixed(4)}，成功 ${pb.outcomes.filter((o) => o.success).length}/失败 ${pb.outcomes.filter((o) => !o.success).length}`);
    }
  }
}
