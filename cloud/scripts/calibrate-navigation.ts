import { calibrateNavigation } from "../src/calibration.ts";

const [database, minInstalls, minCandidateRate, minHoldout, targetRate, asOf, ...extra] = process.argv.slice(2);
if (
  !database ||
  !targetRate ||
  extra.length ||
  (asOf !== undefined && (!Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString() !== asOf))
) {
  console.error(
    "用法：node cloud/scripts/calibrate-navigation.ts <evolution.sqlite> <最低支持安装数> <候选成功率> <最低留出安装数> <留出成功率目标> [UTC时间]",
  );
  process.exit(1);
}
const report = calibrateNavigation(database, {
  now: asOf ? Date.parse(asOf) : Date.now(),
  minInstalls: Number(minInstalls),
  minCandidateRate: Number(minCandidateRate),
  minHoldout: Number(minHoldout),
  targetRate: Number(targetRate),
});
console.log(JSON.stringify(report, null, 2));
if (!report.selected || report.results.some((row) => row.status !== "meets_target")) process.exitCode = 2;
