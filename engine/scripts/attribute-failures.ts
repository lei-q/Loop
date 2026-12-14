/**
 * 失败归因（历史回填）：对所有失败的运行做归因（规则初判，拿不准的交给模型复核），
 * 结果写到 evolution-dev/attributions.json；已归因的不重做（--redo 重做全部）。
 * 用法：node scripts/attribute-failures.ts [--redo]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { attributeFailure, isFailure, type Attribution } from "../src/evolution/attribution.ts";
import { loadModelsConfig } from "../src/models/config.ts";
import { ModelFailureReviewer } from "../src/models/failure-reviewer.ts";
import { piClient } from "../src/models/pi-client.ts";
import { ModelRouter } from "../src/models/router.ts";
import { listRuns, listScopes, readBlob, readRun } from "../src/trajectory/writer.ts";

const B = new URL("../", import.meta.url).pathname;
const T = `${B}trajectory-dev`;
const out = `${B}evolution-dev/attributions.json`;
const redo = process.argv.includes("--redo");
const done: Record<string, Attribution & { task: string }> = existsSync(out) && !redo ? JSON.parse(readFileSync(out, "utf8")) : {};
const router = new ModelRouter(loadModelsConfig(`${B}models.local.json`), piClient);
for (const scope of listScopes(T)) {
  const reviewer = new ModelFailureReviewer(router, () => (ref) => readBlob(T, scope, ref));
  for (const runId of listRuns(T, scope)) {
    if (done[runId]) continue;
    const { events } = readRun(T, scope, runId);
    if (!isFailure(events)) continue;
    const a = await attributeFailure(runId, events, reviewer);
    const st = events[0];
    const task = st && st.type === "RunStarted" ? String(st.payload.task_text) : "";
    if (!a) {
      console.log(`${runId}：复核没做成，下次再归因`);
      continue;
    }
    done[runId] = { ...a, task };
    console.log(`${runId}：${a.primary}${a.secondary ? `+${a.secondary}` : ""}（${a.by === "rule" ? "规则" : "模型"}${a.excluded ? "，不计入能力统计" : ""}）根因步 ${a.rootSeq ?? "?"}｜${a.reason.slice(0, 90)}`);
  }
}
writeFileSync(out, JSON.stringify(done, null, 1));
