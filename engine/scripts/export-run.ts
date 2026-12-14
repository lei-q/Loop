/**
 * 导出一次运行（P3-6）：事件 + 引用的截图/控件树，打成自包含目录，可离线重放。
 *
 * 用法：node scripts/export-run.ts --trajectory trajectory-dev --account xhs-test --run <runId> --out exports/<name>
 */

import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { Scope } from "../src/trajectory/events.ts";
import { exportRun } from "../src/trajectory/export.ts";
import { readBlob, readRun } from "../src/trajectory/writer.ts";

const base = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
};

const root = flag("--trajectory") ?? join(base, "trajectory-dev");
const account = flag("--account");
const runId = flag("--run");
const out = flag("--out") ?? join(base, "exports", runId ?? "run");
if (!runId || (!account && !argv.includes("--user"))) {
  console.error("用法：node scripts/export-run.ts --trajectory <目录> (--account <账号>|--user) --run <runId> --out <目录>");
  process.exit(2);
}
const scope: Scope = account ? { kind: "account", account_id: account } : { kind: "user" };

const r = exportRun({ root, scope, runId, outDir: out });
console.log(`【导出】${runId} → ${r.dir}`);
console.log(`  事件 ${r.events} 条，截图/控件树 ${r.blobs} 个（${(r.bytes / 1024 / 1024).toFixed(1)} MB）`);
if (r.missing.length) console.log(`  缺 ${r.missing.length} 个引用文件（源目录已清理），已记入 manifest`);

// 自检：从导出目录读回来，确认能离线重放
const events = readRun(out, scope, runId).events;
const original = readRun(root, scope, runId).events;
const same = events.length === original.length && events.every((e, i) => e.event_id === original[i]!.event_id);
const blobsOk = [...new Set(original.flatMap((e) => JSON.stringify(e.payload).match(/"sha256":"[0-9a-f]{64}"/g) ?? []))].length === 0 || r.blobs > 0;
console.log(`  自检：读回 ${events.length} 条${same ? "，与源一致" : "，与源不一致"}${blobsOk ? "" : "；截图未随包导出"}`);
if (!same) process.exitCode = 2;
void readBlob;
