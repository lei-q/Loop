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
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { deploymentIdentity, eraseRequest, readInstallation, signCloudRequest } from "../../engine/src/feedback/cloud-request.ts";
import { appHashOf, canonicalJson, sha256Hex } from "./protocol.ts";
import { syncIdleFeedback } from "../../engine/src/feedback/idle-sync.ts";

test("主动诊断绑定已预览版本，按安装撤回并隔离训练用途和留存", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "loop-manual-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const origin = "https://example.invalid";
  const who = deploymentIdentity(join(dir, "app"), origin);
  const release = generateKeyPairSync("ed25519");
  const { server, service } = createCloudServer({
    dataDir: join(dir, "cloud"),
    clientInstallations: { [who.keyId]: who.anonymousId },
    clientPublicKeys: { [who.keyId]: who.publicKeyPem },
    now: () => now,
    bundleKeyId: "test",
    bundlePrivateKeyPem: release.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  async function post(op: string, body: object) {
    const req = signCloudRequest(who, "/v1/evolution/diagnostics/" + op, { installationId: who.anonymousId, ...body });
    return fetch(base + req.path, {
      method: "POST",
      body: req.body,
      headers: {
        "Content-Type": "application/json",
        "X-Client-Key-Id": req.keyId,
        "X-Request-Time": req.at,
        "X-Request-Signature": req.signature,
      },
    });
  }
  const report = {
    schema: 1,
    id: "diag-0123456789abcdef01234567",
    appHash: appHashOf("com.xingin.xhs"),
    appVersion: "9.49.0",
    loopVersion: "0.2.39",
    outcome: "fail",
    steps: [{ operation: "input", result: "input_unconfirmed", changed: false, ms: 250, source: "planner" }],
  };
  const approval = {
    training: false,
    digest: sha256Hex(canonicalJson(report)),
    previewedAt: now - 1000,
    confirmedAt: now,
  };
  for (const patch of [
    { task: "private" },
    { steps: [{ ...report.steps[0], text: "word" }] },
    { steps: [{ ...report.steps[0], operation: "other.app" }] },
  ]) {
    const bad = { ...report, ...patch };
    assert.equal(
      (await post("submit", { report: bad, approval: { ...approval, digest: sha256Hex(canonicalJson(bad)) } })).status,
      400,
    );
  }
  assert.equal((await post("submit", { report, approval: { ...approval, training: undefined } })).status, 400);
  assert.equal((await post("submit", { report, approval, installationId: "another" })).status, 403);
  const sent = await (await post("submit", { report, approval })).json();
  assert.equal(sent.expiresAt, now + 7 * 86400000);
  assert.equal((await (await post("submit", { report, approval })).json()).duplicate, true);
  const admin = () => service.overview({ name: "audit", role: "reviewer" }).diagnostics;
  assert.equal(admin()[0]?.training, false);
  assert.deepEqual(admin()[0]?.report, report);
  assert.deepEqual(service.overview({ name: "view", role: "viewer" }).diagnostics, []);
  assert.deepEqual(service.overview({ name: "release", role: "publisher" }).diagnostics, []);
  assert.equal(service.status().packages, 0);
  assert.equal((await (await post("history", {})).json()).history.length, 1);
  assert.equal((await post("submit", { report, approval: { ...approval, training: true } })).status, 400);
  assert.equal((await post("withdraw", { id: report.id })).status, 200);
  assert.equal((await post("submit", { report, approval })).status, 400);
  assert.deepEqual(admin(), []);
  now += 10;
  const grant = { ...approval, training: true, previewedAt: now, confirmedAt: now };
  assert.equal((await post("submit", { report, approval: grant })).status, 200);
  assert.equal(admin()[0]?.training, true);
  assert.ok(service.eraseFeedback(who.keyId, who.anonymousId, now).ok);
  assert.deepEqual(admin(), []);
  assert.equal((await post("submit", { report, approval: grant })).status, 400);
  now += 10;
  assert.equal(
    (await post("submit", { report, approval: { ...approval, previewedAt: now, confirmedAt: now } })).status,
    200,
  );
  now += 7 * 86400000;
  assert.deepEqual(admin(), []);
  service.maintain();
  now -= 86400000;
  assert.deepEqual(admin(), []);
});

test("新安装仅接收更新，服务保留公钥；轮换、吊销和调试台权限独立", async t => {
  const dir = mkdtempSync(join(tmpdir(), "loop-register-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = generateKeyPairSync("ed25519");
  const token = randomBytes(32).toString("hex");
  const { server, service } = createCloudServer({ dataDir: join(dir, "cloud"), clientInstallations: {}, clientPublicKeys: {},
    registration: true, members: [{ name: "observer", role: "viewer", token }], bundleKeyId: "test",
    bundlePrivateKeyPem: release.privateKey.export({ type: "pkcs8", format: "pem" }).toString() });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}`;
  const request = (r: ReturnType<typeof signCloudRequest>) => fetch(origin + r.path, {
    method: r.body ? "POST" : "GET", body: r.body || undefined, headers: { "Content-Type": "application/json",
      "X-Client-Key-Id": r.keyId, "X-Request-Time": r.at, "X-Request-Signature": r.signature },
  });
  const result = await syncIdleFeedback(join(dir, "user"), "0.2.39", { mode: "receive", sinceMs: 1, origin,
    releaseKeys: { test: release.publicKey.export({ type: "spki", format: "pem" }).toString() }, port: addr.port },
    async r => {
      assert.ok(!r.body.includes("PRIVATE KEY"));
      const response = await request(r);
      assert.equal(response.status, 200);
      return response.json();
    });
  assert.deepEqual(result.warnings, []);
  assert.equal(service.status().packages, 0);
  const overview = origin + "/v1/evolution/admin/overview";
  assert.equal((await fetch(overview)).status, 401);
  const dashboard = await fetch(overview, { headers: { authorization: "Bearer " + token } });
  assert.equal(dashboard.status, 200);
  assert.ok(!(await dashboard.text()).includes(token));
  const id = deploymentIdentity(join(dir, "user"), origin);
  assert.equal(deploymentIdentity(join(dir, "other-scope"), origin).anonymousId, id.anonymousId);
  assert.notEqual(deploymentIdentity(join(dir, "user"), "https://other.example").anonymousId, id.anonymousId);
  const next = generateKeyPairSync("ed25519");
  const path = "/v1/evolution/installations";
  const body = { installationId: id.anonymousId };
  const erase = eraseRequest(join(dir, "user"), origin, Date.now())!;
  assert.equal((await request(erase)).status, 200);
  assert.equal((await (await request(erase)).json()).duplicate, true);
  const wrong = signCloudRequest(id, path + "/erase", { installationId: "other", throughMs: Date.now() });
  assert.equal((await request(wrong)).status, 403);
  const rotate = signCloudRequest(id, path + "/rotate", { ...body, publicKey: next.publicKey.export({ type: "spki", format: "pem" }).toString() });
  assert.equal((await request(rotate)).status, 200);
  assert.equal((await request(signCloudRequest(id, path + "/revoke", body))).status, 401);
  const rotated = { keyId: id.keyId, privateKeyPem: next.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  assert.equal((await request(signCloudRequest(rotated, path + "/revoke", body))).status, 200);
  assert.equal(service.resolveIdentity(id.keyId), null);
  assert.equal((await request(signCloudRequest(id, path, { ...body, publicKey: id.publicKeyPem }))).status, 403);
});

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
  const identity = readInstallation(join(dir, "phone", "identity.json"));
  async function pull(hash: string) {
    const path = "/v1/evolution/bundles?installationId=" + identity.anonymousId + "&clientVersion=0.2.39&engineMajor=0&appHash=" + hash;
    const r = signCloudRequest(identity, path);
    return fetch(origin + path, { headers: { "X-Client-Key-Id": r.keyId, "X-Request-Time": r.at, "X-Request-Signature": r.signature } });
  }
  assert.equal((await (await pull(appHashOf("com.example.demo"))).json()).bundles.length, 1);
  assert.equal((await (await pull(appHashOf("other.app"))).json()).bundles.length, 0);
  assert.equal((await pull("other.app")).status, 400);
  assert.equal((await pull(appHashOf("other.app") + "&appHash=" + appHashOf("com.example.demo"))).status, 400);
  for (const mode of ["blocked", "tampered", "wrong_page", "success"] as const) {
    await t.test(`签名候选技能复验：${mode}`, async () => {
      await trialSmoke(dir, mode);
    });
  }
});
