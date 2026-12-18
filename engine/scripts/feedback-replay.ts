import { readFileSync } from "node:fs";
import { checkBundleSafety, verifyBuiltinBundle, type BuiltinBundle } from "../src/feedback/builtin-bundle.ts";
import { replayBuiltinFixtures } from "../src/evolution/evolver.ts";
import type { AnyTrajectoryEvent } from "../src/trajectory/events.ts";

/**
 * 离线回放反馈包（12-15 计划 Task 10）：验签、安全检查并逐条回放 fixtures；只读，不写本地知识。
 * 用法：node scripts/feedback-replay.ts --bundle <file> --keys <file> [--client-version 0.1.43] [--engine-major 0] [--now <iso>]
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes("--help") || process.argv.length <= 2) {
  console.log("用法：node scripts/feedback-replay.ts --bundle <file> --keys <file> [--client-version <v>] [--engine-major <n>] [--now <iso>]");
  process.exit(process.argv.length <= 2 ? 1 : 0);
}

const bundleFile = arg("bundle");
const keysFile = arg("keys");
if (!bundleFile || !keysFile) {
  console.error("缺少参数：--bundle、--keys 必填");
  process.exit(1);
}
const bundle = JSON.parse(readFileSync(bundleFile, "utf8")) as BuiltinBundle;
const keys = JSON.parse(readFileSync(keysFile, "utf8")) as Record<string, string>;
const nowArg = arg("now");
const now = nowArg ? Date.parse(nowArg) : Date.now();

const verified = verifyBuiltinBundle(bundle, {
  now,
  publicKeys: keys,
  clientVersion: arg("client-version") ?? "0.1.43",
  engineMajor: Number(arg("engine-major") ?? "0"),
});
if (!verified.ok) {
  console.log(JSON.stringify({ stage: "verify", ...verified }, null, 2));
  process.exit(1);
}
const safety = checkBundleSafety(bundle);
if (!safety.ok) {
  console.log(JSON.stringify({ stage: "safety", ...safety }, null, 2));
  process.exit(1);
}
// 默认只读裁判：fixture 的 RunFinished.outcome 与 expected 一致（纯规则，不调模型）
const judge = (events: readonly AnyTrajectoryEvent[]) => {
  const fin = [...events].reverse().find((e) => e.type === "RunFinished");
  return { pass: fin?.type === "RunFinished" && fin.payload.outcome === "success" };
};
const fixtures = bundle.fixtures as ReadonlyArray<{ events: readonly AnyTrajectoryEvent[]; expected: { outcome: "success" | "fail" } }>;
const replay = replayBuiltinFixtures(fixtures, judge);
console.log(JSON.stringify({ stage: "replay", ...replay, candidates: bundle.candidates.length }, null, 2));
process.exit(replay.ok ? 0 : 1);
