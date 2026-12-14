/**
 * 真机验证导航回退能否用上学到的页面图：跳过第 1 级（返回键），让它走“回首页 → 按路径走过去”。
 * 只做导航；全部经原语网关。用法：node scripts/nav-check.ts <序列号> <目标页面的指纹>
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { navigationFrom } from "../src/execution/knowledge-adapters.ts";
import { navigateTo } from "../src/execution/navigation.ts";
import { RunRecorder } from "../src/execution/run.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { readRun, TrajectoryWriter } from "../src/trajectory/writer.ts";

const [serial, target] = process.argv.slice(2);
if (!serial || !target) {
  console.error("用法：node scripts/nav-check.ts <序列号> <目标页面的指纹>");
  process.exit(2);
}
const base = new URL("../", import.meta.url).pathname;
const store = KnowledgeStore.open(`${base}knowledge-dev`);
const device = new AdbDevice(new ExecAdbRunner(serial), { settleMs: 1500 });
const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 }), device);
const writer = new TrajectoryWriter({ root: `${base}trajectory-dev` });
const scope = { kind: "account", account_id: "xhs-test" } as const;
const runId = `nav-check-${Date.now()}`;
const rec = RunRecorder.start(writer, {
  type: "RunStarted",
  run_id: runId,
  scope,
  device_id: serial.replace(/[^A-Za-z0-9._-]/g, "_"),
  source: "execution",
  causation_id: null,
  subgoal_id: null,
  payload: { trigger: "user", task_template: null, task_text: "导航回退验证", mode: "execution", playbook_id: null, pending_action_id: null },
});
const targetNode = store.lookup("com.xingin.xhs", target)?.nodeId;
if (!targetNode) throw new Error("页面图里没有这个指纹");
console.log(`目标节点 ${targetNode}；从首页的路径：${JSON.stringify(store.pathFromHome(target))}`);
const r = await navigateTo(
  {
    gateway,
    observer: device,
    knowledge: navigationFrom(store),
    maxBack: 0,
    isAt: (o) => store.lookup(o.package, o.fingerprint, o.sketch, o.activity)?.nodeId === targetNode,
  },
  rec,
  target,
  "com.xingin.xhs",
);
rec.record({ type: "RunFinished", source: "execution", causation_id: null, subgoal_id: null, payload: { outcome: r.ok ? "success" : "fail", self_reported: "unknown", steps: rec.run.lastSeq, cost: 0, prelim_failure_tag: null } });
console.log(`结果：${r.ok ? `到达，用了第 ${r.level} 级` : "没有到达"}；当前页面 ${r.observation.activity} ${r.observation.fingerprint}`);
for (const e of readRun(`${base}trajectory-dev`, scope, runId).events) {
  if (e.type === "ActionRequested") console.log(`  动作 ${e.payload.primitive} ${JSON.stringify(e.payload.target ?? e.payload.args)}`);
  if (e.type === "NavigationFallback") console.log(`  第 ${e.payload.level} 级：${e.payload.ok ? "成功" : "失败"}`);
}
