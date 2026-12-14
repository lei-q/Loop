/**
 * 轨迹保留（P3-6）：默认只出计划，加 --apply 才真删。
 *
 * 只删已结束且超期的运行；没结束的一律保留；blob 按剩余引用回收。
 * 处理账本在轨迹目录之外，不碰。
 *
 * 用法：node scripts/retention.ts --trajectory trajectory-dev --older-than 30 [--apply]
 */

import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { applyRetention, planRetention } from "../src/trajectory/retention.ts";

const base = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
};

const root = flag("--trajectory") ?? join(base, "trajectory-dev");
const olderThanDays = Number(flag("--older-than") ?? 30);
const apply = argv.includes("--apply");
const now = Date.now();

const plan = planRetention(root, { olderThanDays, now });
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
console.log(`【保留】轨迹 ${root}，超过 ${olderThanDays} 天`);
console.log(`  可删：${plan.deletable.length} 条；未结束保留：${plan.keptUnfinished.length} 条；近期保留：${plan.keptRecent.length} 条`);
for (const r of plan.deletable.slice(0, 10)) {
  console.log(`  - ${r.scope.kind === "user" ? "user" : r.scope.account_id}/${r.runId}（${new Date(r.lastAt).toISOString().slice(0, 10)}）`);
}
if (plan.deletable.length > 10) console.log(`  …共 ${plan.deletable.length} 条`);

if (!apply) {
  console.log("（只出计划；加 --apply 才真删）");
} else {
  const r = applyRetention(root, plan);
  console.log(`【清理】删除 ${r.runs} 条运行、${r.blobs} 个截图/控件树文件，释放 ${mb(r.bytes)}`);
}
