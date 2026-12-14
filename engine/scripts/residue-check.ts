/**
 * 真实残留验证：在输入框里留下"来历不明"的文字，再让一个**新建的** AdbDevice 去清空。
 *
 * 为什么要两个实例：清空端的「我们输入过」证据记在实例里，换一个实例就等于换了一个进程——
 * 残留对清理方来说就是完全陌生的文字。这样能验证「页面别处也显示 / 认不出」时到底走哪条路。
 *
 * 用法：
 *   node scripts/residue-check.ts <序列号> 露营装备     # 先输入，再用新实例清空
 *   node scripts/residue-check.ts <序列号> --clear      # 只清空当前框（不输入）
 */

import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";

const serialArg = process.argv[2];
const arg = process.argv[3];
if (!serialArg || !arg) {
  console.error("用法：node scripts/residue-check.ts <序列号> <要残留的文字>|--clear");
  process.exit(2);
}
const serial: string = serialArg;

function make() {
  const device = new AdbDevice(new ExecAdbRunner(serial), { screenshots: false, unicodeInput: "adbkeyboard", settleMs: 800, restoreIme: true });
  const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 100 }), device);
  return { device, gateway };
}

const ctx = (o: Awaited<ReturnType<AdbDevice["observe"]>>) => ({
  primitive: "",
  channel: "L0" as const,
  args: {},
  target: null,
  app: o.package,
  activity: o.activity,
  pageTexts: o.texts,
  pageKind: null,
  inputFocused: o.inputFocused,
  targetKey: null,
});
const guardCtx = {
  mode: "execution" as const,
  stopAtCommit: false,
  autonomy: null,
  hasInverse: false,
  subgoalRequiresSocial: false,
  socialQuotaRemaining: 0,
  confirmed: null,
};

const show = (label: string, o: Awaited<ReturnType<AdbDevice["observe"]>>) =>
  console.log(`${label}：package=${o.package} focused=${o.inputFocused} composer=${JSON.stringify(o.composerText)} 提示=${o.composerShowsHint ?? false}`);

/** 打开搜索页：启动 app，再点搜索入口（全部经原语网关，不绕过）。 */
async function openSearch(device: AdbDevice, gateway: PrimitiveGateway): Promise<boolean> {
  const act = async (primitive: string, args: Record<string, unknown>, target: { text?: string; content_desc?: string; bounds?: [number, number, number, number] } | null) => {
    const o = await device.observe();
    const auth = await gateway.authorize({ ...ctx(o), primitive, args, target }, guardCtx, null);
    if (!auth.ticket) return false;
    const r = await gateway.execute(auth.ticket);
    console.log(`${primitive} → ${JSON.stringify(r)}`);
    return r.ok;
  };
  const APP = "com.xingin.xhs";
  let o = await device.observe();
  if (o.package !== APP) {
    if (!(await act("act.launch", { package: APP, clear_task: false }, null))) return false;
  }
  o = await device.observe();
  if (o.inputFocused) return true;
  const entry = (o.elements ?? []).find((e) => e.clickable && (e.text === "搜索" || e.desc === "搜索"));
  if (!entry) {
    console.log("页面上找不到搜索入口");
    return false;
  }
  const target = { ...(entry.text ? { text: entry.text } : {}), ...(entry.desc ? { content_desc: entry.desc } : {}), bounds: entry.bounds };
  if (!(await act("act.tap", {}, target))) return false;
  o = await device.observe();
  return o.inputFocused;
}

async function run(device: AdbDevice, gateway: PrimitiveGateway, primitive: string, args: Record<string, unknown>): Promise<void> {
  const before = await device.observe();
  if (!before.inputFocused) {
    console.log("当前页面没有获得焦点的输入框，停止（先把光标放进搜索框再跑）");
    process.exit(1);
  }
  const auth = await gateway.authorize({ ...ctx(before), primitive, args }, guardCtx, null);
  console.log(`守卫：${auth.decision.verdict}（${auth.decision.reason}）`);
  if (!auth.ticket) return;
  const r = await gateway.execute(auth.ticket);
  console.log(`${primitive} → ${JSON.stringify(r)}`);
}

// 0) 先到搜索页（除非已经在那儿）
{
  const navigator = make();
  if (!(await openSearch(navigator.device, navigator.gateway))) {
    console.log("没能打开搜索页，停止");
    process.exit(1);
  }
}

// 1) 先让输入框里有内容：用一个实例输入（它的记忆里会记下这段文字）
if (arg !== "--clear") {
  const writer = make();
  await run(writer.device, writer.gateway, "act.input", { text: arg });
  show("输入后", await writer.device.observe());
}

// 2) 换一个全新的实例来清空：它的记忆是空的，残留对它来说完全陌生
const cleaner = make();
show("清空前（新实例）", await cleaner.device.observe());
await run(cleaner.device, cleaner.gateway, "act.clear_input", {});
show("清空后", await cleaner.device.observe());
