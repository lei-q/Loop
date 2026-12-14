/**
 * 真机验证输入框提示文字的识别：观察 → 清空获得焦点的输入框（经原语网关）→ 再观察。
 * 用法：node scripts/hint-check.ts <序列号>
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";

const serial = process.argv[2];
if (!serial) {
  console.error("用法：node scripts/hint-check.ts <序列号>");
  process.exit(2);
}
const device = new AdbDevice(new ExecAdbRunner(serial), { settleMs: 800 });
const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 100 }), device);
const show = (label: string, o: Awaited<ReturnType<AdbDevice["observe"]>>) =>
  console.log(`${label}：inputFocused=${o.inputFocused} composerText=${JSON.stringify(o.composerText)} showsHint=${o.composerShowsHint}`);

const before = await device.observe();
show("清空前", before);
if (!before.inputFocused) {
  console.log("当前页面没有获得焦点的输入框，停止");
  process.exit(1);
}
const auth = await gateway.authorize(
  { primitive: "act.clear_input", channel: "L0", args: {}, target: null, app: before.package, activity: before.activity, pageTexts: before.texts, pageKind: null, inputFocused: true, targetKey: null },
  { mode: "execution", stopAtCommit: true, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 0, confirmed: null },
  null,
);
console.log(`守卫：${auth.decision.verdict}（${auth.decision.reason}）`);
if (!auth.ticket) process.exit(1);
console.log(`清空：${JSON.stringify(await gateway.execute(auth.ticket))}`);
show("清空后", await device.observe());
show("再观察", await device.observe());
