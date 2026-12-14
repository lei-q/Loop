/**
 * 探路用的单步导航：经原语网关（守卫照常生效）执行一个动作，然后观察并列出当前页面可点击的控件。
 * 只用于测试机上的探路；支付、下单、R3 会被守卫拦截，对外发言会被转草稿（不执行）。
 *
 * 用法：node scripts/step.ts <序列号> <原语|observe> [参数 JSON] [目标 JSON]
 * 例如：node scripts/step.ts 172.25.58.1:5555 act.launch '{"package":"com.sankuai.meituan"}'
 *       node scripts/step.ts 172.25.58.1:5555 act.tap '{}' '{"text":"外卖"}'
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { parseUiTree } from "../src/device/ui-tree.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";

const [serial, primitive, argsJson, targetJson] = process.argv.slice(2);
if (!serial || !primitive) {
  console.error("用法：node scripts/step.ts <序列号> <原语|observe> [参数 JSON] [目标 JSON]");
  process.exit(2);
}
const device = new AdbDevice(new ExecAdbRunner(serial), { settleMs: 1500 });
const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 100 }), device);

if (primitive !== "observe") {
  const before = await device.observe();
  const args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
  const target = targetJson ? JSON.parse(targetJson) : null;
  const auth = await gateway.authorize(
    { primitive, channel: target ? "L1" : "L0", args, target, app: before.package, activity: before.activity, pageTexts: before.texts, pageKind: null, inputFocused: before.inputFocused, targetKey: null },
    { mode: "execution", stopAtCommit: true, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 0, confirmed: null },
    null,
  );
  console.log(`守卫：${auth.decision.verdict}（${auth.decision.riskTier}，${auth.decision.reason}）`);
  if (!auth.ticket) process.exit(1);
  const r = await gateway.execute(auth.ticket);
  console.log(`执行：${r.ok ? "成功" : `失败：${r.error}`}`);
}

const obs = await device.observe();
const nodes = obs.raw?.treeXml ? parseUiTree(obs.raw.treeXml) : [];
console.log(`页面：${obs.package} / ${obs.activity}  指纹：${obs.fingerprint}  控件：${nodes.length}`);
const clickable = nodes
  .filter((n) => n.clickable && n.bounds)
  .map((n) => `${(n.text || n.contentDesc || "（无文字）").slice(0, 20)}  [${n.resourceId.replace(/^.*:id\//, "")}]  ${n.bounds!.join(",")}`);
console.log(clickable.slice(0, 45).join("\n"));
