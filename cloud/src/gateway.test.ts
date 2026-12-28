import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TrajectoryWriter } from "../../engine/src/trajectory/writer.ts";
import { syncIdleFeedback } from "../../engine/src/feedback/idle-sync.ts";
import { createClientGateway } from "./gateway.ts";
import { createCloudServer } from "./server.ts";
import { canonicalJson, verifyEd25519 } from "./protocol.ts";

// 本机一次性证书只由此测试的 HTTPS 客户端信任。
test(
  "HTTPS 网关只转发安装请求，签发服务核对用途、角色和客户端签名",
  { skip: !process.env.LOOP_TEST_TLS },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "loop-gateway-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "server");
    const config =
      "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n";
    writeFileSync(path + ".cnf", config);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-config",
        path + ".cnf",
        "-keyout",
        path + ".key",
        "-out",
        path + ".crt",
      ],
      { stdio: "ignore" },
    );
    const keys = generateKeyPairSync("ed25519");
    const token = randomBytes(24).toString("hex");
    const clientServiceToken = randomBytes(24).toString("hex");
    const releaseKeys = { lab: keys.publicKey.export({ format: "pem", type: "spki" }).toString() };
    const cfg = {
      dataDir: join(dir, "db"),
      registration: true,
      clientPublicKeys: {},
      clientInstallations: {},
      members: [{ name: "viewer", role: "viewer" as const, token }],
      clientServiceToken,
      bundleKeyId: "lab",
      bundlePrivateKeyPem: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    };
    assert.throws(() => createCloudServer({ ...cfg, clientServiceToken: token }), /独立凭据/);
    const { server, service } = createCloudServer(cfg);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const upstream = "http://127.0.0.1:" + addr.port;
    const cert = readFileSync(path + ".crt", "utf8"),
      key = readFileSync(path + ".key", "utf8");
    const gateway = createClientGateway({ upstream, cert, key, clientServiceToken });
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    t.after(() => gateway.close());
    const tls = gateway.address();
    assert.ok(tls && typeof tls !== "string");
    const origin = "https://127.0.0.1:" + tls.port;
    const send = (path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; data: any }>((resolve, reject) => {
        const req = request(origin + path, { ca: cert, method: body ? "POST" : "GET", headers }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode!, data: JSON.parse(text) }));
        });
        req.on("error", reject);
        req.end(body);
      });
    const admin = "/v1/evolution/admin/overview";
    assert.deepEqual(await send("/health", {}), { status: 200, data: { ok: true, service: "evolution-gateway" } });
    assert.equal((await send(admin, { authorization: "Bearer " + token })).status, 404);
    assert.equal((await send("/v1/evolution/installations", { "content-type": "application/json" }, "{}")).status, 401);
    assert.equal(
      (await send("/v1/evolution/installations", { "content-type": "application/json" }, "x".repeat(1025))).status,
      413,
    );
    assert.equal(
      (await fetch(upstream + admin, { headers: { authorization: "Bearer " + clientServiceToken } })).status,
      401,
    );
    assert.equal((await fetch(upstream + admin, { headers: { authorization: "Bearer " + token } })).status, 200);
    const phone = join(dir, "phone");
    const ts = Date.now() - 1000;
    const writer = new TrajectoryWriter({ root: join(phone, "trajectory"), now: () => ts });
    const base = {
      run_id: "tls",
      scope: { kind: "user" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
    };
    writer.append({
      ...base,
      type: "RunStarted",
      payload: { trigger: "user", origin: "chat", task_text: "仅本地", mode: "learning" },
    } as never);
    writer.append({ ...base, type: "RunFinished", payload: { outcome: "success", steps: 0, cost: 0 } } as never);
    const tick = (mode: "receive" | "aggregate") =>
      syncIdleFeedback(phone, "0.2.39", { mode, sinceMs: 1, port: tls.port, origin, releaseKeys }, async (r) => {
        const headers = {
          "content-type": "application/json",
          "x-client-key-id": r.keyId,
          "x-request-time": r.at,
          "x-request-signature": r.signature,
        };
        assert.equal(
          (await fetch(upstream + r.path, { method: r.body ? "POST" : "GET", headers, body: r.body || undefined }))
            .status,
          401,
        );
        const message = await send(r.path, headers, r.body);
        assert.equal(message.status, 200);
        if (!r.body) {
          const { signature, ...body } = message.data.withdrawals;
          assert.ok(verifyEd25519(releaseKeys.lab, Buffer.from(canonicalJson(body)), signature));
        }
        return message.data;
      });
    assert.deepEqual((await tick("receive")).warnings, []);
    assert.equal(service.status().packages, 0);
    const sent = await tick("aggregate");
    assert.deepEqual(sent.warnings, []);
    assert.equal(sent.uploads?.uploaded, 1);
    assert.equal(service.status().aggregate?.totals.runs, 1);
    assert.equal(service.auditLog().filter((a) => a.kind === "register").length, 1);
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal((await send("/health", {})).status, 503);
  },
);
