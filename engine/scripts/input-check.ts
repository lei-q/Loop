/**
 * 真机验证输入与提示文字识别：输入 ASCII → 输入中文 → 清空 → 观察。全部经原语网关；只输入，不搜索、不发送。
 * 需要当前页面有获得焦点的输入框，且设备输入法为 ADBKeyBoard。
 * 用法：node scripts/input-check.ts <序列号>
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";

const serial = process.argv[2];
if (!serial) {
  console.error("用法：node scripts/input-check.ts <序列号>");
  process.exit(2);
}
const device = new AdbDevice(new ExecAdbRunner(serial), { settleMs: 800, unicodeInput: "adbkeyboard" });
const gw = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 100 }), device);
const ctx = { mode: "execution" as const, stopAtCommit: true, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 0, confirmed: null };

async function act(primitive: string, args: Record<string, unknown>) {
  const o = await device.observe();
  if (!o.inputFocused) throw new Error("没有获得焦点的输入框，停止");
  const a = await gw.authorize({ primitive, channel: "L0", args, target: null, app: o.package, activity: o.activity, pageTexts: o.texts, pageKind: null, inputFocused: true, targetKey: null }, ctx, null);
  if (!a.ticket) throw new Error(`守卫拒绝 ${primitive}：${a.decision.reason}`);
  const r = await gw.execute(a.ticket);
  console.log(`${primitive} ${JSON.stringify(args)} → ${r.ok ? "成功" : `失败：${r.error}`}`);
}
async function show(label: string) {
  const o = await device.observe();
  console.log(`  ${label}：activity=${o.activity?.split(".").at(-1)} composerText=${JSON.stringify(o.composerText)} showsHint=${o.composerShowsHint}`);
}

await show("初始");
await act("act.input", { text: "abc" });
await show("输入 ASCII 后");
await act("act.input", { text: "露营" });
await show("输入中文后");
await act("act.clear_input", {});
await show("清空后");
await show("再观察");
