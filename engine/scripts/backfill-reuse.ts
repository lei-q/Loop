/**
 * 把一次已经跑完的运行结果写回知识库（复用回写）。
 *
 * 引擎运行时会自动回写；这个脚本用于补写历史运行，或在排查时单独核对一次运行该怎么记。
 * 用法：
 *   node scripts/backfill-reuse.ts --knowledge host-dev/knowledge --trajectory host-dev/trajectory \
 *     --account fake-account --run task-1796992792788-7f4b0000
 */

import { readRun } from "../src/trajectory/writer.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { recordReuseOutcome } from "../src/evolution/reuse-feedback.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const knowledgeDir = flag("--knowledge");
const trajectoryRoot = flag("--trajectory");
const account = flag("--account");
const runId = flag("--run");
if (!knowledgeDir || !trajectoryRoot || !account || !runId) {
  console.error("用法：node scripts/backfill-reuse.ts --knowledge <目录> --trajectory <目录> --account <账号> --run <runId>");
  process.exit(1);
}

const store = KnowledgeStore.open(knowledgeDir);
const { events } = readRun(trajectoryRoot, { kind: "account", account_id: account }, runId);
if (events.length === 0) {
  console.error(`找不到运行 ${runId}（账号 ${account}，轨迹 ${trajectoryRoot}）`);
  process.exit(1);
}

const fb = recordReuseOutcome({ store, events, runId, now: Date.now() });
console.log(
  fb.recorded === false
    ? `【回写】没有记录：${fb.reason}`
    : `【回写】记一次${fb.recorded === "success" ? "成功" : "失败"}（${fb.playbookId}）：${fb.reason}`,
);
const pb = fb.playbookId ? store.playbook(fb.playbookId) : null;
if (pb) console.log(`【回写】${pb.id} 现在有 ${pb.outcomes.length} 条结果`);
