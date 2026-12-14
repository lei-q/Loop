import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import type { AdbOutput, AdbRunner } from "./adb.ts";
import { AdbDemoRecorder, parseA11yLine, summarizeDemo } from "./demonstration.ts";

const APP = "com.xingin.xhs";
const line = (type: string, cls: string, text: string, desc: string, opts: { pkg?: string; password?: boolean } = {}) =>
  `12-08 11:52:10.880 EventType: ${type}; EventTime: 1; PackageName: ${opts.pkg ?? APP}; MovementGranularity: 0; Action: 0; ContentChangeTypes: []; WindowChangeTypes: [] [ ClassName: ${cls}; Text: [${text}]; ContentDescription: ${desc}; ItemCount: -1; CurrentItemIndex: -1; Enabled: true; Password: ${opts.password ? "true" : "false"}; Checked: false ]; recordCount: 0`;

describe("示范录制：解析无障碍事件", () => {
  test("真机格式的点击事件", () => {
    const e = parseA11yLine(line("TYPE_VIEW_CLICKED", "android.view.ViewGroup", "市集", "市集"));
    assert.deepEqual(e && [e.type, e.pkg, e.text, e.desc], ["TYPE_VIEW_CLICKED", APP, "市集", "市集"]);
  });

  test("整理：记下点击与所在页面；连续输入合并为最终文字；密码框和别的 app（键盘）不记", () => {
    const steps = summarizeDemo(
      [
        line("TYPE_WINDOW_STATE_CHANGED", "com.xingin.xhs.index.v2.IndexActivityV2", "小红书", "null"),
        line("TYPE_VIEW_CLICKED", "android.widget.ImageView", "", "搜索"),
        line("TYPE_VIEW_CLICKED", "android.view.View", "q", "null", { pkg: "com.google.android.inputmethod.latin" }),
        line("TYPE_VIEW_TEXT_CHANGED", "android.widget.EditText", "手", "null"),
        line("TYPE_VIEW_TEXT_CHANGED", "android.widget.EditText", "手冲", "null"),
        line("TYPE_VIEW_TEXT_CHANGED", "android.widget.EditText", "secret", "null", { password: true }),
        line("TYPE_VIEW_CLICKED", "android.widget.TextView", "搜索", "null"),
        line("TYPE_VIEW_SCROLLED", "androidx.recyclerview.widget.RecyclerView", "", "null"),
      ],
      APP,
    );
    assert.deepEqual(
      steps.map((s) => [s.kind, s.text || s.desc, s.activity]),
      [
        ["tap", "搜索", "com.xingin.xhs.index.v2.IndexActivityV2"],
        ["input", "手冲", "com.xingin.xhs.index.v2.IndexActivityV2"],
        ["tap", "搜索", "com.xingin.xhs.index.v2.IndexActivityV2"],
      ],
    );
    assert.ok(!JSON.stringify(steps).includes("secret"), "密码框内容不记录");
  });

  test("结束录制时在设备上结束事件流进程（真机：本机进程退出后设备上的进程还在）", async () => {
    const calls: string[][] = [];
    const adb: AdbRunner = { run: async (args): Promise<AdbOutput> => (calls.push(args), { stdout: Buffer.from(""), stderr: "", code: 0 }) };
    const stdout = new PassThrough();
    let killed = false;
    const child = Object.assign(new EventEmitter(), { stdout, kill: () => ((killed = true), true) }) as unknown as ChildProcess;
    const rec = new AdbDemoRecorder({ serial: "s", adb, app: APP, spawnEvents: () => child });
    rec.start();
    stdout.write(line("TYPE_VIEW_CLICKED", "android.view.ViewGroup", "市集", "市集") + "\n");
    await new Promise((r) => setImmediate(r));
    const steps = await rec.stop();
    assert.equal(killed, true);
    assert.deepEqual(calls, [["shell", "pkill", "-f", "uiautomator events"]]);
    assert.deepEqual(steps.map((s) => s.text), ["市集"]);
  });
});
