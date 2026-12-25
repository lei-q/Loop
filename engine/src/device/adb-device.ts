import type { ExecResult, Executor } from "../governance/gateway.ts";
import type { Observation, Observer } from "../execution/loop.ts";
import type { TargetElement } from "../trajectory/events.ts";
import { assertPackage, shQuote, type AdbRunner } from "./adb.ts";
import { resolveLocator } from "../execution/locator.ts";
import { screenElements, center, focusedInput, locate, parseResumedActivity, parseUiTreeSafe, screenSize, type UiNode } from "./ui-tree.ts";
import { inputKeyOf, Perception } from "./perception.ts";

export interface AdbDeviceOptions {
  /** 是否在每次观察时截图（截图较慢，约 0.5~2 秒）。 */
  screenshots?: boolean;
  /**
   * 非 ASCII 文字（如中文）的输入方式：adb 自带的 `input text` 不支持中文。
   * "adbkeyboard" 需要设备上已安装并启用 ADBKeyBoard 输入法；"none" 时输入中文直接报错。
   */
  unicodeInput?: "adbkeyboard" | "none";
  /**
   * 输入法被切走时自动切回 ADBKeyBoard（修改设备设置，须经用户同意才能打开；用户已于 2026-12-08 同意用于测试机）。
   * 真机发现：HyperOS 会不定期把默认输入法切回上一个输入法。关闭时报告“输入法不对”的关口，请人处理。
   */
  restoreIme?: boolean;
  /** 每个动作执行后等待界面稳定的时间。 */
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DUMP_PATH = "/sdcard/__agent_ui.xml";
export const ADB_KEYBOARD_IME = "com.android.adbkeyboard/.AdbIME";
const KEYCODES: Record<string, number> = { ENTER: 66, BACK: 4, HOME: 3, DEL: 67, DELETE: 67, TAB: 61, SEARCH: 84, ESCAPE: 111, MENU: 82 };
const COMPONENT = /^[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+$/;

/**
 * adb 设备适配器：同时实现观察器（Observer）与执行器（Executor）。
 * 执行器只应交给原语网关持有；运行循环只拿到观察器。
 */
export class AdbDevice implements Observer, Executor {
  private readonly adb: AdbRunner;
  private readonly opts: Required<Omit<AdbDeviceOptions, "sleep">> & { sleep: (ms: number) => Promise<void> };

  constructor(adb: AdbRunner, opts: AdbDeviceOptions = {}) {
    this.adb = adb;
    this.opts = {
      screenshots: opts.screenshots ?? false,
      unicodeInput: opts.unicodeInput ?? "none",
      restoreIme: opts.restoreIme ?? false,
      settleMs: opts.settleMs ?? 500,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    };
  }

  // ---- 观察 ----

  /** 解析与提示文字状态在 Perception 里：RPC 观察走的也是同一份（契约 §2.1）。 */
  private readonly perception = new Perception();
  /**
   * 这些输入框上「组合键 + 删除」报成功却不生效，只能逐字删除。
   * 记住之后不再先试组合键：省一次读回（真机 ~2–4 秒），代价是失去「这次组合键生没生效」的即时判断。
   */
  private readonly needsBackspace = new Set<string>();
  /**
   * 我们在这台设备上输入过的文字。清空时如果框里正是这些字，它就一定是**真实内容**，
   * 不是占位提示——清不掉要如实报失败，不能静默当成占位（真机：残留「果木炭」被误判）。
   */
  private readonly typedTexts = new Set<string>();

  async observe(): Promise<Observation> {
    const treeXml = await this.dumpTree();
    const nodes = treeXml ? parseUiTreeSafe(treeXml) : [];
    const resumed = parseResumedActivity((await this.adb.run(["shell", "dumpsys", "activity", "activities"])).stdout.toString("utf8"));
    const png = this.opts.screenshots ? await this.screenshot() : null;
    const environment = this.opts.unicodeInput === "adbkeyboard" ? { input_method: (await this.currentIme()) === ADB_KEYBOARD_IME } : null;
    return this.perception.observe({
      treeXml,
      pkg: resumed?.package ?? "",
      activity: resumed?.activity ?? null,
      png,
      screen: screenSize(nodes) ?? (await this.displaySize()),
      environment,
    });
  }

  /** 导出控件树；动画进行中可能失败，失败时重试一次，仍失败返回 null（不阻塞任务）。 */
  private async dumpTree(): Promise<string | null> {
    for (let i = 0; i < 2; i++) {
      const d = await this.adb.run(["shell", "uiautomator", "dump", DUMP_PATH]);
      const out = d.stdout.toString("utf8");
      if (d.code !== 0 || /ERROR|null root node/i.test(out + d.stderr)) continue;
      const cat = await this.adb.run(["exec-out", "cat", DUMP_PATH]);
      const xml = cat.stdout.toString("utf8");
      if (cat.code === 0 && xml.includes("<hierarchy")) return xml;
    }
    return null;
  }

  private display: { width: number; height: number } | null | undefined;

  /** 屏幕尺寸（wm size，有 Override 时以它为准）；控件树抓不到时用它算滑动坐标。只查一次。 */
  private async displaySize(): Promise<{ width: number; height: number } | null> {
    if (this.display !== undefined) return this.display;
    const out = (await this.adb.run(["shell", "wm", "size"])).stdout.toString("utf8");
    const m = out.match(/Override size:\s*(\d+)x(\d+)/) ?? out.match(/Physical size:\s*(\d+)x(\d+)/);
    this.display = m ? { width: Number(m[1]), height: Number(m[2]) } : null;
    return this.display;
  }

  private async screenshot(): Promise<Uint8Array | null> {
    const r = await this.adb.run(["exec-out", "screencap", "-p"], { timeoutMs: 10_000 });
    const isPng = r.stdout.length > 8 && r.stdout.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return r.code === 0 && isPng ? new Uint8Array(r.stdout) : null;
  }

  // ---- 执行 ----

  async execute(primitive: string, args: Record<string, unknown>, target: TargetElement | null): Promise<ExecResult> {
    try {
      const r = await this.dispatch(primitive, args, target);
      if (r.ok && primitive !== "act.wait") await this.opts.sleep(this.opts.settleMs);
      return r;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async dispatch(primitive: string, args: Record<string, unknown>, target: TargetElement | null): Promise<ExecResult> {
    switch (primitive) {
      case "act.tap": {
        const p = await this.pointFor(args, target);
        if (!p) return { ok: false, error: "无法唯一定位可用的目标控件", errorCode: "element_stale" };
        if (args["longPress"] === true) {
          const point = p.map(String);
          return this.shell(["input", "swipe", ...point, ...point, "650"]);
        }
        return this.shell(["input", "tap", String(p[0]), String(p[1])]);
      }
      case "act.swipe": {
        const [x1, y1, x2, y2] = ["x1", "y1", "x2", "y2"].map((k) => int(args[k], k));
        const ms = args["durationMs"] === undefined ? 300 : int(args["durationMs"], "durationMs");
        return this.shell(["input", "swipe", String(x1), String(y1), String(x2), String(y2), String(ms)]);
      }
      case "act.input":
        return this.inputText(String(args["text"] ?? ""));
      case "act.clear_input":
        return this.clearInput();
      case "act.key": {
        const key = String(args["key"] ?? "").toUpperCase();
        const code = KEYCODES[key] ?? (/^\d+$/.test(key) ? Number(key) : null);
        if (code === null) return { ok: false, error: `不支持的按键：${key}` };
        return this.shell(["input", "keyevent", String(code)]);
      }
      case "act.back":
        return this.shell(["input", "keyevent", "4"]);
      case "act.home":
        return this.shell(["input", "keyevent", "3"]);
      case "act.launch":
        return this.launch(assertPackage(args["package"]), args["clear_task"] === true);
      case "act.deeplink": {
        const uri = args["uri"];
        if (typeof uri !== "string" || uri === "") return { ok: false, error: "缺少 uri" };
        const cmd = ["am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", shQuote(uri)];
        if (args["package"] !== undefined) cmd.push("-p", assertPackage(args["package"]));
        return this.amResult(cmd);
      }
      case "act.force_stop":
        return this.shell(["am", "force-stop", assertPackage(args["package"])]);
      case "act.wait": {
        const ms = Math.min(int(args["ms"] ?? 1000, "ms"), 10_000);
        await this.opts.sleep(ms);
        return { ok: true, error: null };
      }
      default:
        return { ok: false, error: `adb 执行器不支持 ${primitive}` };
    }
  }

  private async pointFor(args: Record<string, unknown>, target: TargetElement | null): Promise<[number, number] | null> {
    if (target?.locator) {
      const xml = await this.dumpTree();
      if (!xml) return null;
      const current = resolveLocator(screenElements(parseUiTreeSafe(xml), Infinity), target.locator, args.longPress === true);
      if ("reason" in current || !target.bounds || !current.bounds.every((v, i) => v === target.bounds![i]) ||
          current.text !== target.text || current.content_desc !== target.content_desc) return null;
      return center(current.bounds);
    }
    if (args["x"] !== undefined && args["y"] !== undefined && !args.longPress) return [int(args["x"], "x"), int(args["y"], "y")];
    if (target && (target.text || target.resource_id || target.content_desc)) {
      const xml = await this.dumpTree();
      const node = xml ? locate(parseUiTreeSafe(xml), target) : null;
      if (!node?.bounds || (args.longPress && !node.longClickable)) return null;
      return center(node.bounds);
    }
    return target?.bounds && !args.longPress ? center(target.bounds) : null;
  }

  private async inputText(text: string): Promise<ExecResult> {
    if (text === "") return { ok: true, error: null };
    if (/^[\x20-\x7e]*$/.test(text)) {
      // input text 用 %s 表示空格；整体再按设备 shell 转义
      const r = await this.shell(["input", "text", shQuote(text.replace(/%/g, "%%").replace(/ /g, "%s"))]);
      if (r.ok) this.rememberTyped(text);
      return r;
    }
    if (this.opts.unicodeInput !== "adbkeyboard") {
      return { ok: false, error: "输入非 ASCII 文字需要设备安装并启用 ADBKeyBoard 输入法" };
    }
    // 广播只有当前输入法是 ADBKeyBoard 时才会被接收；否则广播照样“成功”，文字却没有输入（真机发现）
    let ime = await this.currentIme();
    const notes: string[] = [];
    if (ime !== ADB_KEYBOARD_IME && this.opts.restoreIme) {
      // 用户同意过：自动切回，并在结果里写明（轨迹可查）
      await this.adb.run(["shell", "ime", "set", ADB_KEYBOARD_IME]);
      const was = ime;
      ime = await this.currentIme();
      notes.push(ime === ADB_KEYBOARD_IME ? `输入法被切到 ${was || "未知"}，已自动切回 ADBKeyBoard` : `输入法被切到 ${was || "未知"}，自动切回失败`);
      if (ime === ADB_KEYBOARD_IME) await this.opts.sleep(300);
    }
    if (ime !== ADB_KEYBOARD_IME) {
      return {
        ...(notes.length ? { notes } : {}),
        ok: false,
        error: `当前输入法不是 ADBKeyBoard（是 ${ime || "未知"}），中文无法输入；需要用户同意后切换输入法`,
        gate: {
          id: "input_method",
          what: `把手机的输入法切换为 ADBKeyBoard（电脑上执行 adb shell ime set ${ADB_KEYBOARD_IME}，多台设备时加 -s <序列号>）`,
          why: `当前输入法是 ${ime || "未知"}，无法输入中文`,
          completionCondition: "当前输入法是 ADBKeyBoard（切换后会自动检测到，不用按回车）",
        },
      };
    }
    const b64 = Buffer.from(text, "utf8").toString("base64");
    const r = await this.amResult(["am", "broadcast", "-a", "ADB_INPUT_B64", "--es", "msg", b64]);
    if (r.ok) this.rememberTyped(text);
    return notes.length ? { ...r, notes } : r;
  }

  /** 记下输入过的文字：只需要近期的一批，防止无限增长。 */
  private rememberTyped(text: string): void {
    this.typedTexts.add(text);
    if (this.typedTexts.size > 200) {
      const first = this.typedTexts.values().next().value;
      if (first !== undefined) this.typedTexts.delete(first);
    }
  }

  private async currentIme(): Promise<string> {
    return (await this.adb.run(["shell", "settings", "get", "secure", "default_input_method"])).stdout.toString("utf8").trim();
  }

  /**
   * 清空获得焦点的输入框：先全选再删除；不支持组合键的系统改为移到末尾后逐个删除。
   *
   * **执行器说成功不等于真的清掉了**（M1 影子运行抓到：组合键报成功、框里的旧搜索词一点没少，
   * 模型反复清空到预算耗尽）。所以删完要读回来看：内容没变就走逐字删除，再没变就按占位提示处理
   * （真机上占位提示是删不掉的，硬判失败会误伤），两种情况都留下说明。
   */
  private async clearInput(): Promise<ExecResult> {
    const first = await this.readFocusedInput();
    if (!first) return { ok: false, error: "没有获得焦点的输入框" };
    const before = first.node.text;
    // 空框（或只剩已知的占位提示）没有可清的东西：不按键、也不再读回验证。
    // 真机上这一步从 12–13 秒降到一次读屏，而搜索类任务里大多数清空都属于这种情况。
    if (before.trim() === "") return { ok: true, error: null };
    if (this.perception.isHint(first.pkg, first.node, before)) {
      return { ok: true, error: null, notes: ["输入框里只有占位提示，跳过清空"] };
    }
    const notes: string[] = [];
    const key = inputKeyOf(first.pkg, first.node);
    // 真实内容的证据：我们自己输入过，或页面别处也显示同一段文字
    const realContent = this.typedTexts.has(before) || first.elsewhere;
    // 这个输入框已知组合键无效：直接逐字删除，少一次读回
    const remembered = this.needsBackspace.has(key);

    let comboWorks = false;
    if (!remembered) {
      const viaCombo = await this.adb.run(["shell", "input", "keycombination", "113", "29"]);
      comboWorks = viaCombo.code === 0 && !/Error|Unknown/i.test(viaCombo.stdout.toString("utf8") + viaCombo.stderr);
    }
    const firstTry = comboWorks ? await this.shell(["input", "keyevent", "67"]) : await this.backspaceAll(before);
    if (!firstTry.ok) return firstTry;

    // 读回验证：组合键在部分 app / 输入法上「成功」却没选中，删除等于没动
    const after = await this.readFocusedInput();
    const unchanged = after !== null && before !== "" && after.node.text === before;
    // 判别命中即使是清空成功也留痕：真机上要能分清「识别为真实内容」与「压根没走到判断」
    if (realContent) notes.push("识别为真实内容，按真实内容清空");

    if (unchanged && comboWorks) {
      // 组合键在这个输入框上无效：记住，下次直接逐字删除
      this.needsBackspace.add(key);
      const fallback = await this.backspaceAll(before);
      if (!fallback.ok) return fallback;
      const afterFallback = await this.readFocusedInput();
      const stillThere = afterFallback !== null && afterFallback.node.text === before;
      if (stillThere) {
        // 逐字删除也改不动：真实内容就如实报失败，只有认不出的才按占位提示处理
        if (realContent) return { ok: false, error: `清空输入框没有生效：内容「${before}」仍在` };
        notes.push("清空后内容没有变化，按占位提示处理");
      } else {
        notes.push("全选删除没有生效，已改用逐字删除");
      }
    } else if (unchanged) {
      if (realContent) return { ok: false, error: `清空输入框没有生效：内容「${before}」仍在` };
      notes.push("逐字删除后内容没有变化，按占位提示处理");
    }

    this.perception.noteCleared(first.pkg, first.node);
    return notes.length > 0 ? { ok: true, error: null, notes } : { ok: true, error: null };
  }

  /** 读一次当前获得焦点的输入框（控件树拿不到时为 null）。 */
  private async readFocusedInput(): Promise<{ node: UiNode; pkg: string; elsewhere: boolean } | null> {
    const xml = await this.dumpTree();
    const nodes = xml ? parseUiTreeSafe(xml) : [];
    const node = focusedInput(nodes);
    if (!node) return null;
    const text = node.text.trim();
    // 同一段文字还出现在别的控件上：多半是历史搜索词被渲染在页面里，不是占位提示
    const elsewhere = text !== "" && nodes.some((n) => n !== node && n.text.trim() === text);
    return { node, pkg: node.packageName || nodes[0]?.packageName || "", elsewhere };
  }

  /** 移到末尾后逐个删除：不依赖组合键，也不依赖选中态。 */
  private async backspaceAll(text: string): Promise<ExecResult> {
    const n = Math.min([...text].length + 2, 500);
    await this.shell(["input", "keyevent", "123"]);
    return this.shell(["input", "keyevent", ...Array.from({ length: n }, () => "67")]);
  }

  private async launch(pkg: string, clearTask: boolean): Promise<ExecResult> {
    if (!clearTask) return this.shell(["monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"]);
    const r = await this.adb.run(["shell", "cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", pkg]);
    const comp = r.stdout.toString("utf8").trim().split(/\r?\n/).at(-1)?.trim() ?? "";
    if (!COMPONENT.test(comp)) return { ok: false, error: `找不到 ${pkg} 的启动页` };
    return this.amResult(["am", "start", "-W", "--activity-clear-task", "-n", comp]);
  }

  private async shell(cmd: string[]): Promise<ExecResult> {
    const r = await this.adb.run(["shell", ...cmd]);
    return r.code === 0 ? { ok: true, error: null } : { ok: false, error: r.stderr.trim() || `adb 退出码 ${r.code}` };
  }

  /** am start / broadcast 出错时退出码仍可能为 0，需要看输出。 */
  private async amResult(cmd: string[]): Promise<ExecResult> {
    const r = await this.adb.run(["shell", ...cmd]);
    const out = r.stdout.toString("utf8") + r.stderr;
    if (r.code !== 0 || /Error|Exception|unable to resolve/i.test(out)) return { ok: false, error: out.trim() || `adb 退出码 ${r.code}` };
    return { ok: true, error: null };
  }
}

function int(v: unknown, name: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n)) throw new Error(`参数 ${name} 必须是整数`);
  return n;
}
