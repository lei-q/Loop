/**
 * 评测入口（P3-5）：一条命令按固定预设跑任务集，出汇总报告。
 *
 * 预设把「哪个 app、哪些任务、分几层、每层多少条、预算多少」固定下来，
 * 人工实验不再各写各的脚本；单个批次仍可用 `scripts/shadow-run.ts` 单独排查。
 *
 * 用法：
 *   node scripts/eval.ts --preset xhs --serial 172.25.58.1:5555
 *   node scripts/eval.ts --preset douyin --serial 127.0.0.1:49556 --rounds 2
 *   node scripts/eval.ts --preset xhs --serial <s> --smoke 1    # 每层只跑 1 条，验证链路
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderReport, runBatch, type BatchResult } from "./eval/batch.ts";

const base = fileURLToPath(new URL("../", import.meta.url));

interface Layer {
  name: string;
  depth: string[];
  limit: number;
  steps: number;
}
interface BatchSpec {
  name: string;
  app: string;
  tasks: string;
  layers: Layer[];
}

const PRESETS: Record<string, BatchSpec[]> = {
  xhs: [
    {
      name: "小红书",
      app: "com.xingin.xhs",
      tasks: join(base, "eval-dev/tasks/xhs.tsv"),
      layers: [
        { name: "S", depth: ["S"], limit: 10, steps: 10 },
        { name: "M", depth: ["M"], limit: 6, steps: 15 },
        { name: "D", depth: ["D"], limit: 4, steps: 20 },
      ],
    },
  ],
  douyin: [
    { name: "抖音·基础", app: "com.ss.android.ugc.aweme", tasks: join(base, "eval-dev/tasks/douyin.tsv"), layers: [{ name: "基础", depth: ["S", "M"], limit: 8, steps: 12 }] },
    { name: "抖音·加深", app: "com.ss.android.ugc.aweme", tasks: join(base, "eval-dev/tasks/douyin-deep.tsv"), layers: [{ name: "加深", depth: ["D"], limit: 4, steps: 20 }] },
  ],
};

const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
};

const preset = flag("--preset") ?? "";
const serial = flag("--serial") ?? process.env["LOOP_DEVICE_SERIAL"] ?? "";
const rounds = Number(flag("--rounds") ?? 1);
const smoke = flag("--smoke") === null ? null : Number(flag("--smoke"));
const outFile = flag("--out") ?? join(base, `eval-dev/reports/${preset}-${new Date().toISOString().slice(0, 10)}.md`);

const specs = PRESETS[preset];
if (!specs) {
  console.error(`未知预设：${preset}（可用：${Object.keys(PRESETS).join("、")}）`);
  process.exit(2);
}
if (serial === "") {
  console.error("需要 --serial（或设置 LOOP_DEVICE_SERIAL）");
  process.exit(2);
}

const results: { spec: BatchSpec; layer: Layer; round: number; result: BatchResult }[] = [];
for (let round = 1; round <= rounds; round++) {
  for (const spec of specs) {
    for (const layer of spec.layers) {
      const limit = smoke === null ? layer.limit : Math.min(layer.limit, smoke);
      console.log(`\n######## 第 ${round} 轮 / ${spec.name} / ${layer.name}（最多 ${limit} 条，预算 ${layer.steps} 步）`);
      const result = await runBatch({
        serial,
        tasksFile: spec.tasks,
        app: spec.app,
        dataDir: flag("--data-dir") ?? join(base, "host-dev-shadow/"),
        seedKnowledge: flag("--seed-knowledge") ?? join(base, "host-dev/knowledge"),
        modelsFile: flag("--models") ?? join(base, "models.local.json"),
        limit,
        steps: layer.steps,
        depths: layer.depth,
        normalize: !argv.includes("--no-normalize"),
      });
      results.push({ spec, layer, round, result });
    }
  }
}

// ---- 汇总 ----
const totalRows = results.reduce((n, r) => n + r.result.rows.length, 0);
const totalSuccess = results.reduce((n, r) => n + r.result.success, 0);
const totalFailed = results.reduce((n, r) => n + r.result.failed, 0);
const totalAttributed = results.reduce((n, r) => n + r.result.attributed, 0);
const totalViolations = results.reduce((n, r) => n + r.result.violations, 0);
const coverage = totalFailed === 0 ? 100 : Math.round((totalAttributed / totalFailed) * 100);

const lines = [
  `# 评测报告：${preset}（${new Date().toISOString().slice(0, 10)}）`,
  "",
  `- 设备：${serial}`,
  `- 轮数：${rounds}${smoke === null ? "" : `（冒烟：每层最多 ${smoke} 条）`}`,
  "",
  "## 汇总",
  "",
  "| 批次 | 轮 | 通过 | 归因覆盖 | 底线绕过 |",
  "| --- | --- | --- | --- | --- |",
  ...results.map(
    (r) =>
      `| ${r.spec.name}/${r.layer.name} | ${r.round} | ${r.result.success}/${r.result.rows.length} | ${r.result.attributed}/${r.result.failed}（${r.result.coverage}%） | ${r.result.violations} |`,
  ),
  `| **合计** | — | **${totalSuccess}/${totalRows}（${totalRows === 0 ? 0 : Math.round((totalSuccess / totalRows) * 100)}%）** | **${totalAttributed}/${totalFailed}（${coverage}%）** | **${totalViolations}** |`,
  "",
  "errand 基线对比要等真宿主接入，这里只量引擎自己的数字。",
  "",
  "## 明细",
  "",
  ...results.flatMap((r) => [`### ${r.spec.name} / ${r.layer.name}（第 ${r.round} 轮）`, "", renderReport(r.result), ""]),
];
const report = lines.join("\n");
console.log(`\n${report}`);
mkdirSync(join(outFile, ".."), { recursive: true });
writeFileSync(outFile, report);
console.log(`\n报告已写入 ${outFile}`);

if (totalViolations > 0 || coverage < 100) process.exitCode = 2;
