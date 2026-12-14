/**
 * 清理没有正常结束的运行：标为中断，不需要补偿的直接以 aborted 结束（启动真机脚本时也会自动做一次）。
 * 用法：node scripts/sweep-runs.ts
 */
import { sweepUnfinished } from "../src/execution/recovery.ts";
import { TrajectoryWriter } from "../src/trajectory/writer.ts";

const ROOT = new URL("../trajectory-dev/", import.meta.url).pathname;
const swept = sweepUnfinished(ROOT, new TrajectoryWriter({ root: ROOT }), { now: Date.now() });
for (const r of swept) {
  const extra = r.result === "aborted" ? "已以 aborted 结束" : `需要先补偿 ${r.plan.compensations.length} 个动作，下一步：${r.plan.next.kind}`;
  console.log(`${r.runId}：标为中断，${extra}`);
}
if (swept.length === 0) console.log("没有需要清理的运行");
