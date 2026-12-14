/**
 * 跨 app 同义步骤报告（P3-4）：只报告，不合并。
 *
 * 扫描一个或多个知识目录里的全部流程，找出"同一个一步动作"出现在多个 app 的情况，
 * 输出候选给人看——要不要抽成公共技能，是人来判断的事。
 *
 * 用法：node scripts/generalize.ts [--knowledge <目录>]... [--out <文件>]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { clusterSteps } from "../src/knowledge/generalization.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";

const base = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
const dirs: string[] = [];
let out: string | null = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--knowledge") dirs.push(argv[++i]!);
  else if (argv[i] === "--out") out = argv[++i] ?? null;
}
if (dirs.length === 0) dirs.push(join(base, "host-dev-shadow/knowledge"), join(base, "knowledge-dev"));

const playbooks = [];
for (const dir of dirs) {
  try {
    const store = KnowledgeStore.open(dir);
    const all = store.allPlaybooks();
    console.log(`【知识】${dir}：${all.length} 条流程`);
    playbooks.push(...all);
  } catch (e) {
    console.log(`【知识】跳过 ${dir}：${(e as Error).message}`);
  }
}

const clusters = clusterSteps(playbooks);
const apps = [...new Set(playbooks.map((p) => p.app))];
const lines = [
  "# 跨 app 同义步骤报告（只报告，不合并）",
  "",
  `- 知识目录：${dirs.join("、")}`,
  `- 流程总数：${playbooks.length}（app：${apps.join("、") || "无"}）`,
  `- 跨 app 候选：${clusters.length} 个`,
  "",
];
if (clusters.length === 0) {
  lines.push("没有跨 app 的候选：要么流程太少，要么各 app 的写法确实不同。", "");
} else {
  lines.push("| 步骤 | 覆盖 app | 出现次数 | 例子 |", "| --- | --- | --- | --- |");
  for (const c of clusters) {
    const example = c.members[0]!;
    lines.push(`| ${c.label} | ${c.apps.join("、")} | ${c.members.length} | ${example.app} / ${example.playbookId}（${example.template}）第 ${example.step} 步 |`);
  }
  lines.push("");
}
const report = lines.join("\n");
console.log(`\n${report}`);
if (out) {
  mkdirSync(join(out, ".."), { recursive: true });
  writeFileSync(out, report);
  console.log(`报告已写入 ${out}`);
}
