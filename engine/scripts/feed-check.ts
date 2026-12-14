/**
 * 诊断：视频流页面（抖音首页）在观察里到底"看得出"什么。
 * 连续两次观察之间滑一下，比对指纹、可见文字、元素与签名，判断是"控件树没变"还是"我们没看"。
 *
 * 用法：node scripts/feed-check.ts <序列号>
 */

import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { screenSignature } from "../src/execution/loop.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { GuardService } from "../src/governance/guard.ts";

const serial = process.argv[2];
if (!serial) {
  console.error("用法：node scripts/feed-check.ts <序列号>");
  process.exit(2);
}
const APP = "com.ss.android.ugc.aweme";

const device = new AdbDevice(new ExecAdbRunner(serial), { screenshots: true, unicodeInput: "none", settleMs: 1200 });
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

async function act(primitive: string, args: Record<string, unknown>) {
  const o = await device.observe();
  const auth = await gateway.authorize(
    { primitive, channel: "L0", args, target: null, app: o.package, activity: o.activity, pageTexts: o.texts, pageKind: null, inputFocused: o.inputFocused, targetKey: null },
    guardCtx,
    null,
  );
  if (!auth.ticket) return { ok: false, error: `守卫拒绝：${auth.decision.reason}` };
  return gateway.execute(auth.ticket);
}

const show = async (label: string) => {
  const o = await device.observe();
  console.log(`\n[${label}]`);
  console.log(`  package=${o.package} activity=${o.activity}`);
  console.log(`  fingerprint=${o.fingerprint} 元素=${(o.elements ?? []).length} 文字=${o.texts.length} 尺寸=${o.screen ? `${o.screen.width}x${o.screen.height}` : "无"} 截图=${o.raw?.png ? `${o.raw.png.length}B` : "无"}`);
  console.log(`  文字前 12：${JSON.stringify(o.texts.slice(0, 12))}`);
  console.log(`  文本态：${JSON.stringify((o.elements ?? []).slice(0, 6).map((e) => `${e.text || e.desc}|${e.clickable ? "可点" : ""}`))}`);
  console.log(`  签名：${screenSignature(o).slice(0, 80)}`);
  return o;
};

// 启动并等待首页
await act("act.launch", { package: APP, clear_task: true });
await new Promise((r) => setTimeout(r, 2500));
const before = await show("首页");

// 上滑一次
const screen = before.screen ?? { width: 1080, height: 2400 };
const cx = Math.round(screen.width / 2);
const r = await act("act.swipe", { x1: cx, y1: Math.round(screen.height * 0.75), x2: cx, y2: Math.round(screen.height * 0.25), durationMs: 300 });
console.log(`\n上滑：${JSON.stringify(r)}`);
await new Promise((r) => setTimeout(r, 1500));
const after = await show("上滑后");

const sigSame = screenSignature(before) === screenSignature(after);
const fpSame = before.fingerprint === after.fingerprint;
const textsSame = JSON.stringify(before.texts) === JSON.stringify(after.texts);
const pngSame = before.raw?.png && after.raw?.png ? Buffer.compare(Buffer.from(before.raw.png), Buffer.from(after.raw.png)) === 0 : null;
console.log(`\n结论：签名${sigSame ? "相同" : "不同"}｜指纹${fpSame ? "相同" : "不同"}｜文字${textsSame ? "相同" : "不同"}｜截图${pngSame === null ? "缺" : pngSame ? "字节相同" : "字节不同"}`);
