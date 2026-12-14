import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AdbOutput } from "./adb.ts";
import { ADB_KEYBOARD_IME } from "./adb-device.ts";
import { DeviceHealth } from "./health.ts";

/**
 * 设备健康检查（P2-15）：开跑前确认设备真的能用。
 * 重点是「断连时明确失败并给原因」——以前会出现 0 次模型调用的空跑。
 */

class FakeAdb {
  readonly calls: string[] = [];
  state = "device";
  keyguard = "isKeyguardShowing=false";
  ime = ADB_KEYBOARD_IME;
  resolveOk = true;
  installed = true;
  imeSet: (() => void) | null = null;

  async run(args: string[]): Promise<AdbOutput> {
    this.calls.push(args.join(" "));
    const out = (s: string, code = 0): AdbOutput => ({ stdout: Buffer.from(s), stderr: "", code });
    if (args[0] === "get-state") return this.state === "device" ? out("device\n") : { stdout: Buffer.from(`${this.state}\n`), stderr: this.state, code: 1 };
    if (args.includes("dumpsys")) return out(this.keyguard);
    if (args.includes("default_input_method")) return out(`${this.ime}\n`);
    if (args.includes("list") && args.includes("packages")) return this.installed ? out("package:com.xingin.xhs\n") : { stdout: Buffer.from(""), stderr: "", code: 0 };
    if (args.includes("resolve-activity")) return this.resolveOk ? out("priority=0 preferredOrder=0\ncom.xingin.xhs/.MainActivity\n") : { stdout: Buffer.from(""), stderr: "Error: Activity not found", code: 1 };
    return out("");
  }
}

const health = (adb: FakeAdb, opts: { needAdbKeyboard?: boolean; app?: string | null; restoreIme?: () => Promise<boolean> } = {}) =>
  new DeviceHealth({ adb, app: opts.app ?? null, needAdbKeyboard: opts.needAdbKeyboard ?? true, ...(opts.restoreIme ? { restoreIme: opts.restoreIme } : {}) });

describe("设备健康检查：能用的设备", () => {
  test("在线、已解锁、输入法对、app 能解析：全过", async () => {
    const r = await health(new FakeAdb(), { app: "com.xingin.xhs" }).check();
    assert.equal(r.ok, true);
    assert.deepEqual(r.checks.map((c) => c.name), ["online", "unlocked", "input_method", "app"]);
  });
});

describe("设备健康检查：不能用的设备要说清为什么", () => {
  test("设备离线：只报这一条，不冒充成任务失败", async () => {
    const adb = new FakeAdb();
    adb.state = "offline";
    const r = await health(adb).check();
    assert.equal(r.ok, false);
    assert.equal(r.checks.length, 1, "离线时不再查别的");
    assert.match(r.checks[0]!.detail, /离线/);
    assert.match(r.checks[0]!.detail, /重连/);
  });

  test("未授权：提示去手机上允许调试", async () => {
    const adb = new FakeAdb();
    adb.state = "unauthorized";
    const r = await health(adb).check();
    assert.match(r.checks[0]!.detail, /未授权/);
    assert.match(r.checks[0]!.detail, /允许 USB 调试/);
  });

  test("锁屏：判失败，且标明要人工解锁", async () => {
    const adb = new FakeAdb();
    adb.keyguard = "isKeyguardShowing=true";
    const r = await health(adb).check();
    const c = r.checks.find((x) => x.name === "unlocked")!;
    assert.equal(c.ok, false);
    assert.equal(c.repair, "manual");
    assert.match(c.detail, /人工解锁/);
  });

  test("装了但取不到启动页：判失败，说明与「没装」区分开", async () => {
    const adb = new FakeAdb();
    adb.resolveOk = false;
    const r = await health(adb, { app: "com.xingin.xhs" }).check();
    assert.equal(r.ok, false);
    assert.match(r.checks.find((c) => c.name === "app")!.detail, /已安装，但取不到启动页/);
  });

  test("没装：提示先安装", async () => {
    const adb = new FakeAdb();
    adb.installed = false;
    const r = await health(adb, { app: "com.xingin.xhs" }).check();
    assert.match(r.checks.find((c) => c.name === "app")!.detail, /没有安装/);
  });
});

describe("设备健康检查：能自动修的只有输入法", () => {
  test("输入法被切走：ensure 切回来并复检通过", async () => {
    const adb = new FakeAdb();
    adb.ime = "com.baidu.input/.ImeService";
    let fixed = 0;
    const h = health(adb, {
      restoreIme: async () => {
        fixed++;
        adb.ime = ADB_KEYBOARD_IME;
        return true;
      },
    });
    const first = await h.check();
    assert.equal(first.ok, false);
    assert.equal(first.checks.find((c) => c.name === "input_method")!.repair, "auto");

    const after = await h.ensure();
    assert.equal(fixed, 1);
    assert.equal(after.ok, true);
    assert.deepEqual(after.repaired, ["input_method"]);
  });

  test("切输入法失败：如实判失败，不假装修好了", async () => {
    const adb = new FakeAdb();
    adb.ime = "com.baidu.input/.ImeService";
    const after = await health(adb, { restoreIme: async () => false }).ensure();
    assert.equal(after.ok, false);
    assert.deepEqual(after.repaired, []);
  });
});
