import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { trialSmoke } from "../scripts/trial-smoke.ts";
import { createCloudServer } from "./server.ts";

test("HTTP + 独立 CLI：签名上报、下发候选、重试和安装回执", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loop-exchange-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const smoke = fileURLToPath(new URL("../scripts/smoke.ts", import.meta.url));
  const exec = promisify(execFile);
  await exec(process.execPath, [smoke, "init", dir]);
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  const { server, service } = createCloudServer(config);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}`;
  assert.equal((await fetch(origin + "/v1/evolution/bundles")).status, 401);
  assert.equal((await fetch(origin + "/v1/evolution/rebuild", { method: "POST" })).status, 404);
  const { stdout } = await exec(process.execPath, [smoke, "exchange", dir], { env: { ...process.env, LOOP_SMOKE_ORIGIN: origin } });
  const result = JSON.parse(stdout);
  assert.equal(result.state, "candidate");
  assert.equal(result.receipts, 1);
  assert.equal(service.status().aggregate?.totals.runs, 6);
  assert.equal(service.rebuild(Date.now() + 1000).bundleId, result.bundleId);
  assert.equal(service.status().bundles, 1);
  for (const mode of ["blocked", "tampered", "wrong_page", "success"] as const) {
    await t.test(`签名候选技能复验：${mode}`, async () => {
      await trialSmoke(dir, mode);
    });
  }
});
