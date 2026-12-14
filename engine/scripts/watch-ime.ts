/**
 * 输入法切换监视（只读）：持续读取设备日志，一旦出现默认输入法变更，
 * 把变更前 3000 行、变更后 300 行存到 device-logs-dev/，用来查清是谁、在什么情况下把输入法切走的。
 * 设备日志缓冲区很小（每类 256 KB），事后去查往往已经被覆盖，所以要边跑边录。
 *
 * 用法：node scripts/watch-ime.ts <序列号>    （Ctrl-C 结束）
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const serial = process.argv[2];
if (!serial) {
  console.error("用法：node scripts/watch-ime.ts <序列号>");
  process.exit(2);
}
const OUT = new URL("../device-logs-dev/", import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const BEFORE = 3000;
const AFTER = 300;
const ring: string[] = [];
let capture: { lines: string[]; left: number; file: string } | null = null;

const child = spawn("adb", ["-s", serial, "logcat", "-v", "threadtime", "-b", "all", "-T", "1"], { stdio: ["ignore", "pipe", "inherit"] });
console.log(`开始监视 ${serial} 的输入法变更，日志写到 ${OUT}`);
createInterface({ input: child.stdout }).on("line", (line) => {
  if (capture) {
    capture.lines.push(line);
    if (--capture.left <= 0) {
      writeFileSync(capture.file, capture.lines.join("\n") + "\n");
      console.log(`已保存：${capture.file}`);
      capture = null;
    }
  }
  if (line.includes("name=default_input_method")) {
    const to = line.match(/name=default_input_method value=(\S+)/)?.[1] ?? "?";
    console.log(`【输入法变更】${line.slice(0, 18)} → ${to}`);
    if (!capture) capture = { lines: [...ring, line], left: AFTER, file: `${OUT}ime-switch-${Date.now()}.log` };
  }
  ring.push(line);
  if (ring.length > BEFORE) ring.shift();
});
child.on("exit", (code) => {
  if (capture) writeFileSync(capture.file, capture.lines.join("\n") + "\n");
  console.log(`logcat 结束（${code}）`);
});
process.on("SIGINT", () => child.kill("SIGINT"));
