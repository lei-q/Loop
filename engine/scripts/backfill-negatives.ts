/**
 * 负向标注回填：对已处理、且复核通过入库的历史运行，补做弯路的负向标注（负向标注功能上线前处理的运行）。
 * 记下已回填的运行，重复执行不会重复标注。
 * 用法：node scripts/backfill-negatives.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { markDetours } from "../src/evolution/evolver.ts";
import { extractTransitions } from "../src/evolution/abstraction.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { listRuns, listScopes, readRun } from "../src/trajectory/writer.ts";

const B = new URL("../", import.meta.url).pathname;
const store = KnowledgeStore.open(`${B}knowledge-dev`);
const ledger = JSON.parse(readFileSync(`${B}evolution-dev/processed.json`, "utf8")) as Record<string, { admitted: boolean; source?: string }>;
const doneFile = `${B}evolution-dev/negatives-backfilled.json`;
const done = new Set<string>(existsSync(doneFile) ? (JSON.parse(readFileSync(doneFile, "utf8")) as string[]) : []);
for (const scope of listScopes(`${B}trajectory-dev`)) {
  for (const runId of listRuns(`${B}trajectory-dev`, scope)) {
    if (!ledger[runId]?.admitted || done.has(runId)) continue;
    const { events } = readRun(`${B}trajectory-dev`, scope, runId);
    const apps = new Set(extractTransitions(events).transitions.map((t) => t.app));
    const source = ledger[runId]!.source === "demonstration" ? "demonstration" : "exploration";
    const marks = markDetours(store, events, apps, { source, runId, judged: "dual_judge" }, runId, Date.now());
    for (const m of marks) console.log(`${runId}：在「${m.label}」上标注弯路（任务：${m.intent}）`);
    done.add(runId);
  }
}
writeFileSync(doneFile, JSON.stringify([...done], null, 1));
console.log(`回填完成，共检查 ${done.size} 次运行`);
