/**
 * 页面指纹相似度校准（实验校准计划阶段 1）：读取开发轨迹中每个不同指纹的控件树，
 * 打印两两之间的骨架相似度，供人工判断“同一页面 / 不同页面”并选定阈值。
 * 用法：node scripts/calibrate-fingerprint.ts [轨迹根目录]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseUiTree, skeletonSketch, visibleTexts } from "../src/device/ui-tree.ts";
import { jaccard } from "../src/shared/skeleton.ts";
import { listRuns, listScopes, readRun } from "../src/trajectory/writer.ts";

const root = process.argv[2] ?? new URL("../trajectory-dev/", import.meta.url).pathname;
const pages = new Map<string, { activity: string; sketch: number[]; sample: string; seen: number }>();
for (const scope of listScopes(root)) {
  const blobs = join(root, scope.kind === "account" ? join("account", scope.account_id) : "user", "blobs");
  for (const run of listRuns(root, scope)) {
    for (const e of readRun(root, scope, run).events) {
      if (e.type !== "ObservationTaken" || !e.payload.fingerprint || !e.payload.tree) continue;
      const p = pages.get(e.payload.fingerprint);
      if (p) {
        p.seen++;
        continue;
      }
      const nodes = parseUiTree(readFileSync(join(blobs, `${e.payload.tree.sha256}.xml`), "utf8"));
      pages.set(e.payload.fingerprint, { activity: e.payload.activity.split(".").at(-1)!, sketch: skeletonSketch(nodes), sample: visibleTexts(nodes).slice(0, 4).join(" / ").slice(0, 60), seen: 1 });
    }
  }
}
const fps = [...pages.keys()];
fps.forEach((fp, i) => {
  const p = pages.get(fp)!;
  console.log(`#${i} ${fp} ${p.activity} 出现 ${p.seen} 次  ${p.sample}`);
});
console.log("\n两两相似度（同一 activity 的才参与匹配）：");
console.log("     " + fps.map((_, j) => `#${j}`.padStart(5)).join(""));
fps.forEach((a, i) => console.log(`#${i}`.padEnd(5) + fps.map((b) => jaccard(pages.get(a)!.sketch, pages.get(b)!.sketch).toFixed(2).padStart(5)).join("")));
