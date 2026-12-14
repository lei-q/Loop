import { spawn, type ChildProcess } from "node:child_process";
import type { DemoRecorder, DemoStep } from "../execution/loop.ts";
import type { AdbRunner } from "./adb.ts";

/**
 * 示范录制（19.3 知识求助）：人在手机上示范时，adb 看不到触摸，但无障碍事件流（uiautomator events）
 * 不管点击从哪里来（实体触摸、云手机控制台注入），都会报出被点中的控件及其文字、描述，以及输入框文字的变化。
 * 真机发现：
 * - 云手机控制台的点击是注入的，getevent 录不到，所以用无障碍事件；
 * - 事件流运行时 uiautomator dump 会静默失败，所以示范期间不观察屏幕；
 * - 结束本机的 adb 进程不会结束设备上的事件流进程，必须在设备上结束它，否则之后的控件树导出全部失败。
 */

interface A11yEvent {
  at: string;
  type: string;
  pkg: string;
  className: string;
  text: string;
  desc: string;
  password: boolean;
}

export function parseA11yLine(line: string): A11yEvent | null {
  const m = line.match(/^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+) EventType: (TYPE_[A-Z_]+);.*?PackageName: ([^;]+);.*?\[ ClassName: ([^;]+); Text: \[(.*?)\]; ContentDescription: (.*?); ItemCount/);
  if (!m) return null;
  return {
    at: m[1]!,
    type: m[2]!,
    pkg: m[3]!.trim(),
    className: m[4]!.trim(),
    text: m[5]!.trim(),
    desc: m[6]!.trim() === "null" ? "" : m[6]!.trim(),
    password: /Password: true/.test(line),
  };
}

/** 把事件流整理成示范步骤：只取目标 app 里的点击和输入；连续的输入合并为最终文字；密码框的内容不记录。 */
export function summarizeDemo(lines: readonly string[], app: string): DemoStep[] {
  const steps: DemoStep[] = [];
  let activity: string | null = null;
  for (const line of lines) {
    const e = parseA11yLine(line);
    if (!e || e.pkg !== app) continue;
    if (e.type === "TYPE_WINDOW_STATE_CHANGED") {
      if (/Activity/.test(e.className)) activity = e.className;
      continue;
    }
    if (e.type === "TYPE_VIEW_CLICKED") {
      const text = e.text.split(", ")[0]!.trim();
      if (!text && !e.desc) continue;
      steps.push({ kind: "tap", text, desc: e.desc, className: e.className, activity, at: e.at });
      continue;
    }
    if (e.type === "TYPE_VIEW_TEXT_CHANGED") {
      if (e.password) continue;
      const last = steps.at(-1);
      if (last?.kind === "input") {
        last.text = e.text;
        last.at = e.at;
      } else steps.push({ kind: "input", text: e.text, desc: "", className: e.className, activity, at: e.at });
    }
  }
  return steps.filter((s) => s.kind === "tap" || s.text !== "");
}

/** 基于 adb 的示范录制器。spawnEvents 可替换，便于测试。 */
export class AdbDemoRecorder implements DemoRecorder {
  private readonly serial: string;
  private readonly adb: AdbRunner;
  private readonly app: string;
  private readonly spawnEvents: (serial: string) => ChildProcess;
  private child: ChildProcess | null = null;
  private buf = "";
  private lines: string[] = [];

  constructor(opts: { serial: string; adb: AdbRunner; app: string; spawnEvents?: (serial: string) => ChildProcess }) {
    this.serial = opts.serial;
    this.adb = opts.adb;
    this.app = opts.app;
    this.spawnEvents = opts.spawnEvents ?? ((s) => spawn("adb", ["-s", s, "shell", "uiautomator", "events"], { stdio: ["ignore", "pipe", "ignore"] }));
  }

  start(): void {
    if (this.child) return;
    this.lines = [];
    this.buf = "";
    this.child = this.spawnEvents(this.serial);
    this.child.stdout?.on("data", (d: Buffer) => {
      this.buf += d.toString("utf8");
      const parts = this.buf.split("\n");
      this.buf = parts.pop() ?? "";
      this.lines.push(...parts);
    });
  }

  async stop(): Promise<DemoStep[]> {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    // 设备上的事件流进程不会随本机进程退出，必须在设备上结束
    await this.adb.run(["shell", "pkill", "-f", "uiautomator events"]);
    if (this.buf) this.lines.push(this.buf);
    return summarizeDemo(this.lines, this.app);
  }
}
