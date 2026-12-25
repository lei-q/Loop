import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
const root = join(import.meta.dir, "../../..");
// Keep the console DB, configuration, build artifacts and diagnostic keys out of the analysis project.
export async function snapshot(dir: string) {
  async function copy(relative: string) {
    const src = join(root, relative);
    for (const entry of await readdir(src, { withFileTypes: true })) {
      const name = entry.name;
      if (
        name.startsWith(".") ||
        entry.isSymbolicLink() ||
        ["node_modules", "target", "dist", "output", "build", "tests", "fixtures"].includes(name)
      )
        continue;
      const path = join(relative, name);
      if (entry.isDirectory()) {
        await copy(path);
        continue;
      }
      if (
        !entry.isFile() ||
        !/\.(rs|ts|tsx|sql)$/.test(name) ||
        name.includes(".test.") ||
        (await stat(join(root, path))).size > 500000
      )
        continue;
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await copyFile(join(root, path), join(dir, path));
    }
  }
  for (const source of [
    "src-tauri/src",
    "crates/loop-core/src",
    "agent/computer",
    "agent/planner",
    "agent/skills",
    "engine/src",
    "src/loop",
    "shared",
  ])
    await copy(source);
}
import type { Item } from "../../../shared/diagnostic-model";
export function command() {
  const native = Bun.which(process.platform === "win32" ? "codex.exe" : "codex");
  if (native) return [native];
  const cmd = Bun.which("codex.cmd"),
    node = Bun.which("node");
  if (cmd && node) {
    const file = join(dirname(cmd), "node_modules/@openai/codex/bin/codex.js");
    if (existsSync(file)) return [node, file];
  }
  throw Error("没有找到 Codex CLI。请在启动调试台的环境中安装并登录 Codex。");
}
export async function askCodex(os: string, records: Item[]) {
  const input =
    "只读分析 LOOP 的诊断数据。只查当前仓库相关源码，不访问日志、用户资料、配置或联网，不执行修复。按证据、可能原因、源码位置、修复建议、验证步骤用中文输出。时间为毫秒，记录可能不完整，相关性不代表因果。工作树未必与客户端同版本。\n" +
    JSON.stringify({ os, records });
  const dir = await mkdtemp(join(tmpdir(), "loop-diagnostic-review-"));
  try {
    await snapshot(dir);
    const p = Bun.spawn(
      [
        ...command(),
        "exec",
        "--skip-git-repo-check",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--sandbox",
        "read-only",
        "-",
      ],
      { cwd: dir, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "ignore", windowsHide: true },
    );
    const limit = setTimeout(() => p.kill(), 180000);
    try {
      const out = await new Response(p.stdout).text();
      if ((await p.exited) !== 0 || !out.trim())
        throw Error("Codex 分析失败或超过 3 分钟，请检查 CLI 版本及登录状态后重试");
      return out.slice(-12000);
    } finally {
      clearTimeout(limit);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
