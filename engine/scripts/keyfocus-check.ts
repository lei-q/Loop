/**
 * 诊断：键盘事件为什么没落进输入框。
 *
 * 思路是把「控件树说聚焦」和「系统实际把按键交给谁」摆在一起看：
 * 1. uiautomator 视角：输入框 focused=true、内容是什么；
 * 2. 系统视角：dumpsys input_method 的当前输入法、焦点窗口、是否有输入连接；
 * 3. 实测：经原语网关发一次删除键，看内容有没有变。
 *
 * 用法：node scripts/keyfocus-check.ts <序列号> [要输入的文字]
 */

import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";

const serialArg = process.argv[2];
const text = process.argv[3] ?? "露营装备";
if (!serialArg) {
  console.error("用法：node scripts/keyfocus-check.ts <序列号> [要输入的文字]");
  process.exit(2);
}
const serial: string = serialArg;

const adb = new ExecAdbRunner(serial);
const device = new AdbDevice(adb, { screenshots: false, unicodeInput: "adbkeyboard", settleMs: 800, restoreIme: true });
const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 100 }), device);

const guardCtx = {
  mode: "execution" as const,
  stopAtCommit: false,
  autonomy: null,
  hasInverse: false,
  subgoalRequiresSocial: false,
  socialQuotaRemaining: 0,
  confirmed: null,
};

async function act(primitive: string, args: Record<string, unknown>, target: { text?: string; content_desc?: string; bounds?: [number, number, number, number] } | null = null) {
  const o = await device.observe();
  const auth = await gateway.authorize(
    { primitive, channel: "L0", args, target, app: o.package, activity: o.activity, pageTexts: o.texts, pageKind: null, inputFocused: o.inputFocused, targetKey: null },
    guardCtx,
    null,
  );
  if (!auth.ticket) return { ok: false, error: `守卫拒绝：${auth.decision.reason}` };
  return gateway.execute(auth.ticket);
}

const show = async (label: string) => {
  const o = await device.observe();
  console.log(`${label}：package=${o.package} activity=${o.activity} focused=${o.inputFocused} composer=${JSON.stringify(o.composerText)}`);
  return o;
};

async function dumpDumpsys(tag: string, cmd: string[], grep: RegExp): Promise<void> {
  const r = await adb.run(cmd);
  const out = (r.stdout.toString("utf8") + r.stderr).split("\n").filter((l) => grep.test(l));
  console.log(`\n[${tag}]`);
  if (out.length === 0) console.log("  （没有匹配行）");
  for (const line of out.slice(0, 12)) console.log(`  ${line.trim()}`);
}

// 1) 先到搜索页：回桌面 → 清任务栈启动 → 在首页找搜索入口
{
  await show("起点");
  await act("act.home", {});
  await act("act.launch", { package: "com.xingin.xhs", clear_task: true });
  const now = await device.observe();
  if (!now.inputFocused) {
    const entry = (now.elements ?? []).find((e) => e.clickable && (e.text === "搜索" || e.desc === "搜索"));
    if (!entry) {
      console.log(`当前页 ${now.activity} 上找不到搜索入口，停止`);
      process.exit(1);
    }
    await act("act.tap", {}, { ...(entry.text ? { text: entry.text } : {}), ...(entry.desc ? { content_desc: entry.desc } : {}), bounds: entry.bounds });
  }
}

// 2) 输入一段文字，制造「框里有内容」的状态
console.log(`\n输入「${text}」：${JSON.stringify(await act("act.input", { text }))}`);
await show("输入后");

// 3) 系统视角：谁拿着输入连接
await dumpDumpsys("input_method", ["shell", "dumpsys", "input_method"], /mCurMethodId|mCurId|mInputShown|mServedView|mServedInputConnection|mCurFocusedWindow|mBoundToMethod/);
await dumpDumpsys("window focus", ["shell", "dumpsys", "window"], /mCurrentFocus|mFocusedApp/);

// 4) 实测：发一次删除键，看内容有没有变
const before = await device.observe();
console.log(`\n发一次 DEL（67）`);
const keyResult = await act("act.key", { key: "67" });
const after = await device.observe();
console.log(`结果：${JSON.stringify(keyResult)}`);
console.log(`发送前 composer=${JSON.stringify(before.composerText)}；发送后 composer=${JSON.stringify(after.composerText)}`);
console.log(after.composerText === before.composerText ? "→ 按键没有改变内容（没落进输入框）" : "→ 按键生效，内容变了");
