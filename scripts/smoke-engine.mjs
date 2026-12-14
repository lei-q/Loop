// 在空工作目录里离线检查实际的引擎二进制，不读取本机路由，也不连接设备。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

assert.equal(process.argv.length, 3, "用法：node scripts/smoke-engine.mjs <引擎二进制>");
const binary = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(), "loop-engine-smoke-"));
const env = { ...process.env };
delete env.LOOP_CONSTITUTION;
const hello = {
  jsonrpc: "2.0", id: 1, method: "engine.hello",
  params: {
    protocolVersion: "1", hostVersion: "smoke", deviceIds: ["fixture"], primitiveManifest: ["act.tap"],
    safetyFloor: { commitWords: [], humanOnlyKinds: [], taintedPolicy: true },
    modelRoutes: {
      consent: { screenshots: false, uiTree: false, acknowledgedAt: "2000-01-01" },
      endpoints: { fixture: { baseUrl: "https://example.invalid/v1", apiKey: "fixture" } },
      roles: { default: { endpoint: "fixture", model: "fixture" } },
    },
    dataDir: join(dir, "data"),
  },
};

try {
  const child = spawnSync(binary, [], { cwd: dir, env, input: `${JSON.stringify(hello)}\n`, encoding: "utf8", timeout: 15_000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr || `引擎退出：${child.signal}`);
  const reply = JSON.parse(child.stdout.trim());
  assert.equal(reply.jsonrpc, "2.0");
  assert.equal(reply.id, hello.id);
  assert.equal(reply.result?.schemaVersion, 1, `引擎握手失败：${reply.error?.message ?? child.stdout}`);
  console.log(`smoke ok: ${binary} 完成 engine.hello 并通过签名规则校验`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
