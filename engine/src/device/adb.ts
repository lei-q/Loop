import { execFile } from "node:child_process";

export interface AdbOutput {
  stdout: Buffer;
  stderr: string;
  code: number;
}

/** 执行一条 adb 命令（不含 -s 序列号）。便于在测试中替换。 */
export interface AdbRunner {
  run(args: string[], opts?: { timeoutMs?: number }): Promise<AdbOutput>;
}

/**
 * 真实的 adb 运行器：用 execFile 直接调用，不经过主机 shell。
 * 注意：`adb shell <参数...>` 会在设备端把参数拼成一条 shell 命令，
 * 所以传给设备 shell 的每个参数都必须先经 shQuote 转义。
 */
export class ExecAdbRunner implements AdbRunner {
  private readonly adbPath: string;
  private readonly serial: string;

  constructor(serial: string, adbPath = "adb") {
    if (!/^[A-Za-z0-9._:-]+$/.test(serial)) throw new Error(`设备序列号不合法：${serial}`);
    this.serial = serial;
    this.adbPath = adbPath;
  }

  run(args: string[], opts: { timeoutMs?: number } = {}): Promise<AdbOutput> {
    return new Promise((resolve) => {
      execFile(
        this.adbPath,
        ["-s", this.serial, ...args],
        { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 20_000 },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
          resolve({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr).toString("utf8"), code });
        },
      );
    });
  }
}

/** 设备端 shell 的单引号转义：整体包进单引号，内部的单引号写成 '\''。 */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 包名只允许字母、数字、下划线和点。 */
export function assertPackage(pkg: unknown): string {
  if (typeof pkg !== "string" || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(pkg)) {
    throw new Error(`包名不合法：${String(pkg)}`);
  }
  return pkg;
}
