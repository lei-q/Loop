import { readFileSync } from "node:fs";
import { installBuiltinBundle, type BuiltinBundle } from "../src/feedback/builtin-bundle.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";

/**
 * 本地安装签名反馈包（12-15 计划 Task 10）：P0 只读本地文件，不联网。
 * 用法：node scripts/feedback-pull.ts --bundle <file> --keys <file> --knowledge <dir> [--client-version 0.1.43] [--engine-major 0] [--now <iso>]
 * keys 文件是 JSON 对象：{ "<keyId>": "<PEM>" }。
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes("--help") || process.argv.length <= 2) {
  console.log("用法：node scripts/feedback-pull.ts --bundle <file> --keys <file> --knowledge <dir> [--client-version <v>] [--engine-major <n>] [--now <iso>]");
  process.exit(process.argv.length <= 2 ? 1 : 0);
}

const bundleFile = arg("bundle");
const keysFile = arg("keys");
const knowledgeDir = arg("knowledge");
if (!bundleFile || !keysFile || !knowledgeDir) {
  console.error("缺少参数：--bundle、--keys、--knowledge 必填");
  process.exit(1);
}

const bundle = JSON.parse(readFileSync(bundleFile, "utf8")) as BuiltinBundle;
const keys = JSON.parse(readFileSync(keysFile, "utf8")) as Record<string, string>;
const nowArg = arg("now");
const now = nowArg ? Date.parse(nowArg) : Date.now();
if (!Number.isFinite(now)) {
  console.error("--now 不是合法时间");
  process.exit(1);
}
const store = KnowledgeStore.open(knowledgeDir);
const result = installBuiltinBundle(bundle, {
  store,
  now,
  clientVersion: arg("client-version") ?? "0.1.43",
  engineMajor: Number(arg("engine-major") ?? "0"),
  publicKeys: keys,
});
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
