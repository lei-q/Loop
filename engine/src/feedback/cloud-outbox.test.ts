import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { analyzeSummaries } from "../evolution/analyzer.ts";
import type { RunSummary } from "../evolution/telemetry.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { buildCloudPackage, ed25519Signer, newInstallation, type CloudEvolutionPackage, type CloudIngestResponse } from "./cloud-contract.ts";
import { CloudOutbox, type CloudUploader } from "./cloud-outbox.ts";

const AT = "2026-12-16T00:00:00.000Z";
const NOW = Date.parse("2026-12-16T01:00:00.000Z");
const keyPair = generateKeyPairSync("ed25519");
const PRIVATE_PEM = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_PEM = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const PUBLIC_KEYS = { "test-key": PUBLIC_PEM };
const SIGNER = ed25519Signer("test-key", PRIVATE_PEM);
const INSTALL = newInstallation({ secret: "outbox-test-secret" });
const root = () => mkdtempSync(join(tmpdir(), "loop-cloud-outbox-"));

function summary(runId: string): RunSummary {
  return {
    runId,
    scopeKey: "account:aaaaaaaaaaaa",
    app: "com.xingin.xhs",
    mode: "execution",
    playbookId: null,
    outcome: "fail",
    failureTag: "perception",
    modelCalls: 1,
    modelTimeouts: 0,
    actionCount: 1,
    actionFailures: 0,
    guardBlocks: 0,
    assistance: { security: 0, knowledge: 0, clarify: 0 },
    cost: 0.01,
    steps: 1,
    changedActions: 1,
    at: AT,
  };
}

function events(runId: string): AnyTrajectoryEvent[] {
  const ev = (type: string, payload: Record<string, unknown>) =>
    ({
      event_id: `${runId}-${type}`,
      schema_version: 1,
      type,
      run_id: runId,
      seq: 1,
      ts: AT,
      scope: { kind: "account", account_id: "acct-123" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload,
    }) as unknown as AnyTrajectoryEvent;
  return [
    ev("RunStarted", { trigger: "user", task_template: null, task_text: "打开设置", mode: "execution", playbook_id: null, pending_action_id: null }),
    ev("RunFinished", { outcome: "fail", self_reported: "fail", steps: 1, cost: 0.01, prelim_failure_tag: "perception" }),
  ];
}

function pkg(runId = "f1"): CloudEvolutionPackage {
  const analysis = analyzeSummaries([summary(runId)], AT);
  return buildCloudPackage({
    createdAt: AT,
    installation: { anonymousId: INSTALL.anonymousId, clientVersion: "0.1.43", engineVersion: "0.1.43", platform: "darwin" },
    consent: { mode: "samples", policyVersion: "2026-12-16" },
    sampleWindow: { from: AT, to: AT, runCount: 1 },
    scope: "global",
    stats: analysis.snapshot,
    failureClusters: analysis.failureClusters,
    cases: [{ runId, events: events(runId), outcome: "fail" }],
    installationSecret: INSTALL.secret,
    signer: SIGNER,
  });
}

function outbox(dir: string, now: () => number = () => NOW, extra: Partial<ConstructorParameters<typeof CloudOutbox>[0]> = {}): CloudOutbox {
  return new CloudOutbox({ dir, now, publicKeys: PUBLIC_KEYS, ...extra });
}

const uploader = (fn: (p: CloudEvolutionPackage) => Promise<CloudIngestResponse> | CloudIngestResponse): CloudUploader & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, upload: async (p) => { calls.push(p.packageId); return fn(p); } };
};

describe("云端 outbox（Task 8）", () => {
  test("合法包入队写 pending；同一 packageId 重试幂等不重复入队；非法包拒绝且不落盘", () => {
    const dir = root();
    const box = outbox(dir);
    const p = pkg();
    assert.deepEqual(box.enqueue(p), { ok: true, packageId: p.packageId, duplicate: false });
    assert.deepEqual(readdirSync(join(dir, "pending")), [`${p.packageId}.json`]);
    assert.deepEqual(box.enqueue(p), { ok: true, packageId: p.packageId, duplicate: true });
    assert.equal(readdirSync(join(dir, "pending")).length, 1);

    const badDir = root();
    const badBox = outbox(badDir);
    const tampered = { ...p, packageId: "pkg-0123456789abcdef", stats: { ...p.stats, runs: 9 } };
    const r = badBox.enqueue(tampered);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "bad_digest");
    assert.equal(existsSync(join(badDir, "pending")), false, "非法包不落盘");
  });

  test("轮换后拒绝签名不匹配、已失效和其他安装的旧队列", async () => {
    const next = generateKeyPairSync("ed25519");
    const signer = ed25519Signer("test-key", next.privateKey);
    for (const mode of ["tampered", "expired", "other"]) {
      const dir = root();
      const packet = pkg(mode);
      assert.ok(outbox(dir).enqueue(packet).ok);
      if (mode === "tampered") {
        packet.integrity.signature!.value = "a".repeat(86) + "==";
        writeFileSync(join(dir, "pending", packet.packageId + ".json"), JSON.stringify(packet));
      }
      const rotated = outbox(dir, () => NOW, {
        publicKeys: { "test-key": next.publicKey },
        rotation: { signer, anonymousId: mode === "other" ? newInstallation().anonymousId : INSTALL.anonymousId,
          previousKeys: [{ publicKey: PUBLIC_PEM, until: mode === "expired" ? NOW : NOW + 1 }] },
      });
      const up = uploader(() => ({ status: "accepted", feedbackId: "fb-1" }));
      assert.equal((await rotated.uploadPending(up)).rejected, 1);
      assert.equal(up.calls.length, 0);
      assert.equal(rotated.status().quarantine, 1);
    }
  });

  test("accepted 移到 sent 并记回执；duplicate 也移到 sent；不重复发送", async () => {
    const dir = root();
    const box = outbox(dir);
    const p = pkg();
    box.enqueue(p);
    const up = uploader(() => ({ status: "accepted", feedbackId: "fb-1" }));
    assert.deepEqual(await box.uploadPending(up), { uploaded: 1, duplicate: 0, retryable: 0, rejected: 0, skipped: 0 });
    assert.deepEqual(readdirSync(join(dir, "pending")), []);
    assert.deepEqual(readdirSync(join(dir, "sent")).sort(), [`${p.packageId}.json`, `${p.packageId}.meta.json`].sort());
    assert.deepEqual(box.sentReceipt(p.packageId), { feedbackId: "fb-1", uploadedAt: new Date(NOW).toISOString(), status: "accepted" });
    assert.deepEqual(await box.uploadPending(up), { uploaded: 0, duplicate: 0, retryable: 0, rejected: 0, skipped: 0 });
    assert.equal(up.calls.length, 1, "同一包不重复发送");
    assert.deepEqual(box.enqueue(p), { ok: true, packageId: p.packageId, duplicate: true });

    const dir2 = root();
    const box2 = outbox(dir2);
    const p2 = pkg();
    box2.enqueue(p2);
    const dup = uploader(() => ({ status: "duplicate", feedbackId: "fb-old" }));
    assert.deepEqual(await box2.uploadPending(dup), { uploaded: 0, duplicate: 1, retryable: 0, rejected: 0, skipped: 0 });
    assert.deepEqual(box2.sentReceipt(p2.packageId), { feedbackId: "fb-old", uploadedAt: new Date(NOW).toISOString(), status: "duplicate" });
  });

  test("retryable 保留 pending 并指数退避；退避期内跳过；到期重试成功", async () => {
    const dir = root();
    let now = NOW;
    const box = outbox(dir, () => now, { backoffBaseMs: 1000, backoffMaxMs: 8000 });
    const p = pkg();
    box.enqueue(p);
    const fail = uploader(() => ({ status: "retryable", retryAfterSeconds: 2, reason: "服务繁忙" }));
    assert.deepEqual(await box.uploadPending(fail), { uploaded: 0, duplicate: 0, retryable: 1, rejected: 0, skipped: 0 });
    assert.deepEqual(readdirSync(join(dir, "pending")).sort(), [`${p.packageId}.json`, `${p.packageId}.meta.json`].sort());
    const meta = JSON.parse(readFileSync(join(dir, "pending", `${p.packageId}.meta.json`), "utf8"));
    assert.equal(meta.attempts, 1);
    assert.equal(meta.lastError, "服务繁忙");
    assert.equal(meta.nextAttemptAt, new Date(NOW + 2000).toISOString(), "retryAfter 优先于基础退避");

    now += 1000;
    assert.deepEqual(await box.uploadPending(fail), { uploaded: 0, duplicate: 0, retryable: 0, rejected: 0, skipped: 1 });
    assert.equal(fail.calls.length, 1, "退避期内不重试");

    now += 1000;
    const ok = uploader(() => ({ status: "accepted", feedbackId: "fb-2" }));
    assert.deepEqual(await box.uploadPending(ok), { uploaded: 1, duplicate: 0, retryable: 0, rejected: 0, skipped: 0 });
    assert.deepEqual(readdirSync(join(dir, "pending")), []);
  });

  test("rejected 移到 quarantine 并保留本地原因；上传抛错按 retryable 处理", async () => {
    const dir = root();
    const box = outbox(dir);
    const p = pkg();
    box.enqueue(p);
    const rej = uploader(() => ({ status: "rejected", code: "pii_residual", reason: "服务端发现残留个人信息" }));
    assert.deepEqual(await box.uploadPending(rej), { uploaded: 0, duplicate: 0, retryable: 0, rejected: 1, skipped: 0 });
    assert.deepEqual(readdirSync(join(dir, "quarantine")).sort(), [`${p.packageId}.json`, `${p.packageId}.reason.json`].sort());
    assert.equal(box.quarantineReason(p.packageId)?.code, "pii_residual");
    assert.match(box.quarantineReason(p.packageId)?.reason ?? "", /残留个人信息/);
    const again = box.enqueue(p);
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.code, "quarantined");

    const dir2 = root();
    const box2 = outbox(dir2);
    const p2 = pkg();
    box2.enqueue(p2);
    const boom = uploader(() => { throw new Error("网络断开"); });
    assert.deepEqual(await box2.uploadPending(boom), { uploaded: 0, duplicate: 0, retryable: 1, rejected: 0, skipped: 0 });
    assert.equal(JSON.parse(readFileSync(join(dir2, "pending", `${p2.packageId}.meta.json`), "utf8")).lastError, "网络断开");
  });

  test("被篡改的 pending 包不交给 uploader，直接隔离；未知响应按 retryable", async () => {
    const dir = root();
    const box = outbox(dir);
    const p = pkg();
    box.enqueue(p);
    const file = join(dir, "pending", `${p.packageId}.json`);
    const raw = JSON.parse(readFileSync(file, "utf8")) as CloudEvolutionPackage;
    raw.stats.runs = 42;
    writeFileSync(file, JSON.stringify(raw));
    const up = uploader(() => ({ status: "accepted", feedbackId: "fb-x" }));
    assert.deepEqual(await box.uploadPending(up), { uploaded: 0, duplicate: 0, retryable: 0, rejected: 1, skipped: 0 });
    assert.equal(up.calls.length, 0, "篡改包不交给 uploader");
    assert.equal(box.quarantineReason(p.packageId)?.code, "bad_digest");

    const dir2 = root();
    const box2 = outbox(dir2);
    const p2 = pkg();
    box2.enqueue(p2);
    const weird = { upload: async () => ({ status: "wat" }) as unknown as CloudIngestResponse };
    assert.deepEqual(await box2.uploadPending(weird), { uploaded: 0, duplicate: 0, retryable: 1, rejected: 0, skipped: 0 });
  });

  test("每日上传上限与 pending 总量上限生效", async () => {
    const dir = root();
    const box = outbox(dir, () => NOW, { dailyUploadLimit: 1 });
    const a = pkg("a");
    const b = buildCloudPackage({
      createdAt: AT,
      installation: { anonymousId: INSTALL.anonymousId, clientVersion: "0.1.43", engineVersion: "0.1.43", platform: "darwin" },
      consent: { mode: "aggregate", policyVersion: "2026-12-16" },
      sampleWindow: { from: AT, to: AT, runCount: 1 },
      scope: "global",
      stats: a.stats,
      failureClusters: a.failureClusters,
      installationSecret: INSTALL.secret,
      signer: SIGNER,
    });
    box.enqueue(a);
    box.enqueue(b);
    const up = uploader(() => ({ status: "accepted", feedbackId: "fb" }));
    assert.deepEqual(await box.uploadPending(up), { uploaded: 1, duplicate: 0, retryable: 0, rejected: 0, skipped: 1 });
    assert.equal(up.calls.length, 1);

    const fullDir = root();
    const full = outbox(fullDir, () => NOW, { maxPending: 1 });
    assert.equal(full.enqueue(a).ok, true);
    const r = full.enqueue(b);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "pending_full");
  });
});
