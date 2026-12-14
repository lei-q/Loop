/**
 * 影子运行（M1，契约 §7）：单次批次，可指定任务集、分层与预算。
 *
 * 一条命令跑固定预设见 `scripts/eval.ts`；这里保留单批入口，便于排查某一条任务。
 *
 * 用法：
 *   node scripts/shadow-run.ts --serial 172.25.58.1:5555 --tasks eval-dev/tasks/xhs.tsv --limit 5
 *   node scripts/shadow-run.ts --serial 127.0.0.1:49556 --app com.ss.android.ugc.aweme --tasks eval-dev/tasks/douyin.tsv
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderReport, runBatch } from "./eval/batch.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
};

const base = fileURLToPath(new URL("../", import.meta.url));
const serial = flag("--serial") ?? process.env["LOOP_DEVICE_SERIAL"] ?? "";
if (serial === "") {
  console.error("影子运行要打真机：需要 --serial（或设置 LOOP_DEVICE_SERIAL）");
  process.exit(1);
}

const result = await runBatch({
  serial,
  tasksFile: flag("--tasks") ?? join(base, "eval-dev/tasks/xhs.tsv"),
  app: flag("--app") ?? "com.xingin.xhs",
  dataDir: flag("--data-dir") ?? join(base, "host-dev-shadow/"),
  seedKnowledge: flag("--seed-knowledge") ?? join(base, "host-dev/knowledge"),
  modelsFile: flag("--models") ?? join(base, "models.local.json"),
  limit: Number(flag("--limit") ?? 5),
  steps: Number(flag("--steps") ?? 12),
  depths: (flag("--depth") ?? "").split(",").map((x) => x.trim()).filter((x) => x !== ""),
  normalize: !argv.includes("--no-normalize"),
  rpcTimeoutMs: Number(flag("--rpc-timeout") ?? 180_000),
});

const report = renderReport(result);
console.log(`\n${report}`);

const outFile = flag("--out");
if (outFile) {
  mkdirSync(join(outFile, ".."), { recursive: true });
  writeFileSync(outFile, report);
  console.log(`\n报告已写入 ${outFile}`);
}

if (result.violations > 0 || result.coverage < 100) process.exitCode = 2;
