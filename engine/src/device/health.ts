import type { AdbRunner } from "./adb.ts";
import { ADB_KEYBOARD_IME } from "./adb-device.ts";

/**
 * 设备健康检查（契约 §2.3、P2-15）：开跑之前先确认这台设备真的能用。
 *
 * 真机教训：设备断连时运行照样启动，跑完是「0 次模型调用、0 个动作」的空跑，
 * 看起来像任务失败，其实手机根本没连上。这里把它变成一句明确的话：哪一项不满足、能不能自动修。
 * 能自动修的只有输入法（用户已同意在测试机上切回）；解锁、重连、装 app 都要人来。
 */

export type CheckName = "online" | "unlocked" | "input_method" | "app";

export interface HealthCheck {
  name: CheckName;
  ok: boolean;
  /** 给人看的说明：为什么不过、下一步做什么。 */
  detail: string;
  repair: "auto" | "manual" | null;
}

export interface HealthReport {
  ok: boolean;
  checks: HealthCheck[];
  /** 这一次自动修好了哪几项。 */
  repaired: CheckName[];
}

export interface DeviceHealthDeps {
  adb: AdbRunner;
  /** 要确认能启动的 app；不给就不查这一项。 */
  app?: string | null;
  /** 需要 ADBKeyBoard 输入法时才查这一项（美团机用百度输入法，不能查）。 */
  needAdbKeyboard?: boolean;
  /** 自动切回输入法；用户已同意的那台设备才注入。 */
  restoreIme?: () => Promise<boolean>;
}

const text = (b: Buffer): string => b.toString("utf8").trim();

export class DeviceHealth {
  private readonly deps: DeviceHealthDeps;

  constructor(deps: DeviceHealthDeps) {
    this.deps = deps;
  }

  async check(): Promise<HealthReport> {
    const checks: HealthCheck[] = [];
    const online = await this.checkOnline();
    checks.push(online);
    // 设备不在线时后面的查询都没有意义，直接返回这一条
    if (!online.ok) return { ok: false, checks, repaired: [] };
    checks.push(await this.checkUnlocked());
    if (this.deps.needAdbKeyboard) checks.push(await this.checkIme());
    if (this.deps.app) checks.push(await this.checkApp(this.deps.app));
    return { ok: checks.every((c) => c.ok), checks, repaired: [] };
  }

  /** 检查 → 修能修的 → 再检查一次。返回的报表达了「修过之后」的状态。 */
  async ensure(): Promise<HealthReport> {
    const first = await this.check();
    if (first.ok || !this.deps.restoreIme) return first;
    const ime = first.checks.find((c) => c.name === "input_method" && !c.ok && c.repair === "auto");
    if (!ime) return first;
    const fixed = await this.deps.restoreIme();
    const again = await this.check();
    return { ...again, repaired: fixed && again.checks.some((c) => c.name === "input_method" && c.ok) ? ["input_method"] : [] };
  }

  private async checkOnline(): Promise<HealthCheck> {
    const out = await this.deps.adb.run(["get-state"], { timeoutMs: 5_000 });
    const state = text(out.stdout);
    if (out.code === 0 && state === "device") return { name: "online", ok: true, detail: "设备在线", repair: null };
    const why = state || out.stderr || `exit ${out.code}`;
    const hint = /unauthorized/.test(why) ? "设备未授权：在手机上点「允许 USB 调试」" : /offline/.test(why) ? "设备离线：拔插数据线或重连无线调试" : "设备不在列表：确认已连接且已解锁";
    return { name: "online", ok: false, detail: `adb 看不到这台设备（${why}）：${hint}`, repair: "manual" };
  }

  private async checkUnlocked(): Promise<HealthCheck> {
    const out = await this.deps.adb.run(["shell", "dumpsys", "window"], { timeoutMs: 10_000 });
    const body = text(out.stdout);
    if (out.code !== 0 || body === "") return { name: "unlocked", ok: false, detail: `读不到锁屏状态（${out.stderr || `exit ${out.code}`}）`, repair: "manual" };
    if (/isKeyguardShowing=false/.test(body)) return { name: "unlocked", ok: true, detail: "已解锁", repair: null };
    return { name: "unlocked", ok: false, detail: "设备锁屏：需要人工解锁后重跑", repair: "manual" };
  }

  private async checkIme(): Promise<HealthCheck> {
    const out = await this.deps.adb.run(["shell", "settings", "get", "secure", "default_input_method"], { timeoutMs: 5_000 });
    const ime = text(out.stdout);
    if (ime.includes(ADB_KEYBOARD_IME)) return { name: "input_method", ok: true, detail: "输入法是 ADBKeyBoard", repair: null };
    return { name: "input_method", ok: false, detail: `输入法不是 ADBKeyBoard（当前：${ime || "未知"}），会切回去`, repair: "auto" };
  }

  private async checkApp(app: string): Promise<HealthCheck> {
    // 先看装没装：这条命令在所有版本都稳定
    const listed = await this.deps.adb.run(["shell", "pm", "list", "packages", app], { timeoutMs: 10_000 });
    if (!text(listed.stdout).includes(`package:${app}`)) {
      return { name: "app", ok: false, detail: `${app} 没有安装：请先安装再跑`, repair: "manual" };
    }
    // 再看能不能启动：`-a` 必须小写（真机：大写 -A 在这个 Android 版本上直接抛异常，被误判成「没装」）
    const out = await this.deps.adb.run(["shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", app], { timeoutMs: 10_000 });
    const body = text(out.stdout);
    if (out.code === 0 && body.includes(`${app}/`)) return { name: "app", ok: true, detail: `${app} 可以启动`, repair: null };
    return { name: "app", ok: false, detail: `${app} 已安装，但取不到启动页：确认这个 app 有可启动的界面`, repair: "manual" };
  }
}
