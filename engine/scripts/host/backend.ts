/**
 * 假宿主的设备后端：把协议里的 `device.observe` / `device.act` 落到真设备或内存假设备。
 *
 * 这一层在宿主侧，**底线就判在这里**（契约 §5）：提交词没有用户放行就不执行，
 * 引擎收到 `blocked` 要按守卫拦截处理，不能原样重试。
 */

import { AdbDevice } from "../../src/device/adb-device.ts";
import { ExecAdbRunner } from "../../src/device/adb.ts";
import type { TargetElement } from "../../src/trajectory/events.ts";

/** `device.observe.result` 的形状（契约 §2.1），时间戳都按本机时间给。 */
export interface RawObservation {
  windowId?: number;
  stream?: { frameAtMs: number; skewMs: number };
  at: string;
  package: string;
  activity: string;
  treeXml: string | null;
  treeError: string | null;
  pngB64: string | null;
  screenError: string | null;
  screen: { width: number; height: number };
  /** 环境条件是否满足（如 input_method）：引擎据此自动发现关口已被人处理（契约 v1.1）。 */
  environment?: Record<string, boolean>;
  timings: { screencapMs: number; dumpMs: number; foregroundMs: number; totalMs: number };
}

export type HostAction = Record<string, unknown> & { kind: string };

export interface ActResult {
  ok: boolean;
  ms?: number;
  via?: "ime" | "input" | "paste" | "scrcpy-text" | "scrcpy";
  outcomeUnknown?: boolean;
  errorCode?: string;
  suggestion?: string;
  /** 执行中值得记下的事（自动切回输入法、清空改用逐字删除等）。 */
  notes?: string[];
  error?: string;
  gate?: { id: string; what: string; why: string; completionCondition: string };
  blocked?: { reason: "commit_denied" | "takeover" | "human_only" | "tainted"; word?: string; askId?: string };
}

export interface DeviceBackend {
  observe(deviceId: string): Promise<RawObservation>;
  act(deviceId: string, action: HostAction): Promise<ActResult>;
}

/** 宿主底线的最小实现：提交词。真实的接管冻结、验证码冻结、tainted 由真宿主实现。 */
export class HostFloor {
  private readonly commitWords: readonly string[];
  constructor(commitWords: readonly string[]) {
    this.commitWords = commitWords;
  }

  /** 点这些词要用户放行；返回被拦下的词。 */
  deny(action: HostAction): { reason: "commit_denied"; word: string } | null {
    if (action["kind"] !== "tap" && action["kind"] !== "longPress") return null;
    const target = action["target"] as { text?: string; desc?: string } | undefined;
    const words = [target?.text, target?.desc].filter((x): x is string => typeof x === "string");
    for (const w of words) {
      if (this.commitWords.some((c) => w.includes(c))) return { reason: "commit_denied", word: w };
    }
    return null;
  }
}

export interface AdbBackendOptions {
  serial: string;
  /** 是否用 ADBKeyBoard 输入中文；默认用（与 run-task 一致）。 */
  adbKeyboard?: boolean;
  floor: HostFloor;
  screenshots?: boolean;
}

/** 真设备后端：宿主侧用 adb 实现原语，引擎看不到 adb。 */
export class AdbBackend implements DeviceBackend {
  private readonly device: AdbDevice;
  private readonly floor: HostFloor;

  constructor(opts: AdbBackendOptions) {
    this.floor = opts.floor;
    const runner = new ExecAdbRunner(opts.serial);
    this.device = new AdbDevice(
      runner,
      opts.adbKeyboard === false
        ? { screenshots: opts.screenshots ?? true, unicodeInput: "none", settleMs: 1200 }
        : { screenshots: opts.screenshots ?? true, unicodeInput: "adbkeyboard", settleMs: 1200, restoreIme: true },
    );
  }

  async observe(_deviceId: string): Promise<RawObservation> {
    const started = Date.now();
    const o = await this.device.observe();
    const totalMs = Date.now() - started;
    const png = o.raw?.png ?? null;
    return {
      at: new Date().toISOString(),
      package: o.package,
      activity: o.activity ?? "",
      treeXml: o.raw?.treeXml ?? null,
      treeError: o.raw?.treeXml ? null : "控件树为空",
      pngB64: png ? Buffer.from(png).toString("base64") : null,
      screenError: null,
      screen: o.screen ?? { width: 1080, height: 2400 },
      ...(o.environment ? { environment: o.environment } : {}),
      // 只测总耗时：分项要走读屏 jar，假宿主先不装（契约允许逐项补）
      timings: { screencapMs: 0, dumpMs: 0, foregroundMs: 0, totalMs },
    };
  }

  async act(_deviceId: string, action: HostAction): Promise<ActResult> {
    const deny = this.floor.deny(action);
    if (deny) return { ok: false, blocked: deny };
    const mapped = toPrimitive(action);
    if (!mapped) return { ok: false, error: `宿主不支持的动作：${action.kind}` };
    const started = Date.now();
    const r = await this.device.execute(mapped.primitive, mapped.args, mapped.target);
    return {
      ok: r.ok,
      ms: Date.now() - started,
      ...(r.outcomeUnknown ? { outcomeUnknown: true } : {}),
      ...(r.errorCode ? { errorCode: r.errorCode } : {}),
      ...(r.suggestion ? { suggestion: r.suggestion } : {}),
      ...(r.via ? { via: r.via } : {}),
      ...(r.notes?.length ? { notes: r.notes } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(r.gate ? { gate: r.gate } : {}),
      ...(r.blocked ? { blocked: r.blocked } : {}),
    };
  }
}

export interface FakeBackendOptions {
  floor?: HostFloor;
  /** 环境条件（如 input_method）：用来验证「人处理完关口后引擎自动发现」。 */
  environment?: Record<string, boolean>;
  /** 每一屏：控件树 XML 与前台信息。动作执行后按序推进，用来验证「动作改变了页面」。 */
  screens?: { treeXml: string; package: string; activity: string; screen?: { width: number; height: number } }[];
}

/** 内存假设备：不碰手机，只验证协议与循环。 */
export class FakeBackend implements DeviceBackend {
  private readonly screens: NonNullable<FakeBackendOptions["screens"]>;
  private readonly floor: HostFloor;
  private index = 0;
  readonly actions: HostAction[] = [];

  constructor(opts: FakeBackendOptions = {}) {
    this.floor = opts.floor ?? new HostFloor([]);
    this.screens = opts.screens ?? [
      {
        treeXml: hierarchy("com.demo.app", "com.demo.app.Main", [
          { text: "设置", bounds: "[100,200][500,300]", clickable: true },
        ]),
        package: "com.demo.app",
        activity: "com.demo.app.Main",
      },
      {
        treeXml: hierarchy("com.demo.app", "com.demo.app.Settings", [
          { text: "设置", bounds: "[100,100][500,180]", clickable: false },
          { text: "账号与安全", bounds: "[100,300][800,380]", clickable: true },
        ]),
        package: "com.demo.app",
        activity: "com.demo.app.Settings",
      },
    ];
  }

  async observe(_deviceId: string): Promise<RawObservation> {
    const s = this.screens[Math.min(this.index, this.screens.length - 1)]!;
    return {
      at: new Date().toISOString(),
      package: s.package,
      activity: s.activity,
      treeXml: s.treeXml,
      treeError: null,
      pngB64: null,
      screenError: null,
      screen: s.screen ?? { width: 1080, height: 2400 },
      timings: { screencapMs: 0, dumpMs: 0, foregroundMs: 0, totalMs: 1 },
    };
  }

  async act(_deviceId: string, action: HostAction): Promise<ActResult> {
    const deny = this.floor.deny(action);
    if (deny) return { ok: false, blocked: deny };
    this.actions.push(action);
    // 有点击就翻到下一屏：循环要能看出「动作改变了页面」
    if (action["kind"] === "tap" && this.index < this.screens.length - 1) this.index++;
    return { ok: true, ms: 1 };
  }
}

function hierarchy(pkg: string, activity: string, nodes: { text: string; bounds: string; clickable?: boolean }[]): string {
  const body = nodes
    .map(
      (n, i) =>
        `<node index="${i}" class="android.widget.TextView" package="${pkg}" text="${n.text}" resource-id="${pkg}:id/text${i}" clickable="${n.clickable === true}" enabled="true" focused="false" bounds="${n.bounds}" />`,
    )
    .join("");
  return `<hierarchy rotation="0"><node index="0" class="android.widget.FrameLayout" package="${pkg}" text="" resource-id="" clickable="false" enabled="true" focused="false" bounds="[0,0][1080,2400]" activity="${activity}">${body}</node></hierarchy>`;
}

/** 协议动作 → 引擎原语（宿主内部用，不出现在协议里）。 */
function toPrimitive(action: HostAction): { primitive: string; args: Record<string, unknown>; target: TargetElement | null } | null {
  switch (action["kind"]) {
    case "navigate": {
      const app = action["package"];
      if (app === "com.xingin.xhs" && action["destination"] === "search") {
        return { primitive: "act.deeplink", args: { package: app, uri: "xhsdiscover://search/recommend" }, target: null };
      }
      if (app === "com.ss.android.ugc.aweme" && action["destination"] === "search_results" && typeof action["keyword"] === "string") {
        const uri = "snssdk1128://search/result?keyword=" + encodeURIComponent(action["keyword"]);
        return { primitive: "act.deeplink", args: { package: app, uri }, target: null };
      }
      return null;
    }
    case "longPress":
    case "tap": {
      const t = action["target"] as (TargetElement & { desc?: string }) | undefined;
      const target: TargetElement | null = t
        ? {
            ...(t.text !== undefined ? { text: t.text } : {}),
            ...(t.locator ? { locator: t.locator } : {}),
            ...(t.desc !== undefined ? { content_desc: t.desc } : {}),
            ...(t.resource_id !== undefined ? { resource_id: t.resource_id } : {}),
            ...(t.bounds !== undefined ? { bounds: t.bounds } : {}),
          }
        : null;
      const args: Record<string, unknown> = {};
      if (action.kind === "longPress") args["longPress"] = true;
      if (action["x"] !== undefined) {
        args["x"] = action["x"];
        args["y"] = action["y"];
      }
      return { primitive: "act.tap", args, target };
    }
    case "swipe":
      return {
        primitive: "act.swipe",
        args: { x1: action["x1"], y1: action["y1"], x2: action["x2"], y2: action["y2"], durationMs: action["durationMs"] ?? 300 },
        target: null,
      };
    case "text":
      if (action["clear"] === true) return { primitive: "act.clear_input", args: {}, target: null };
      return { primitive: "act.input", args: { text: String(action["text"] ?? "") }, target: null };
    case "key":
      return { primitive: "act.key", args: { key: action["key"] }, target: null };
    case "back":
      return { primitive: "act.back", args: {}, target: null };
    case "home":
      return { primitive: "act.home", args: {}, target: null };
    case "launch":
      return { primitive: "act.launch", args: { package: action["package"], clear_task: action["clear_task"] === true }, target: null };
    case "stop":
      return { primitive: "act.force_stop", args: { package: action["package"] }, target: null };
    default:
      return null;
  }
}
