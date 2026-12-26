import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { KnowledgeStore } from "../knowledge/store.ts";
import { TrajectoryWriter } from "../trajectory/writer.ts";
import { appHashOf, canonicalJson, newInstallation } from "./cloud-contract.ts";
import { readInstallation } from "./cloud-request.ts";
import { syncIdleFeedback, type CloudTransport, type IdleSyncConfig } from "./idle-sync.ts";

const now = Date.parse("2026-12-17T12:00:00.000Z");
const cfg: IdleSyncConfig = { mode: "aggregate", sinceMs: now - 1000, port: 18787 };
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "idle-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cloud = join(dir, "cloud");
  mkdirSync(cloud);
  const inst = newInstallation();
  const release = generateKeyPairSync("ed25519");
  const key = generateKeyPairSync("ed25519");
  writeFileSync(
    join(cloud, "identity.json"),
    JSON.stringify({
      ...inst,
      keyId: `inst-${inst.anonymousId.slice(5)}`,
      privateKeyPem: key.privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  );
  writeFileSync(join(cloud, "keys.json"), JSON.stringify({ release: release.publicKey.export({ type: "spki", format: "pem" }) }));
  function run(at: number, id: string, metadata: Record<string, unknown> = {}) {
    const writer = new TrajectoryWriter({ root: join(dir, "trajectory"), now: () => at, fsync: false });
    const base = {
      run_id: id,
      scope: { kind: "user" as const },
      device_id: null,
      source: "execution" as const,
      causation_id: null,
      subgoal_id: null,
    };
    writer.append({
      ...base,
      type: "RunStarted",
      payload: {
        trigger: "user",
        ...metadata,
        task_text: "不外发这段话",
        task_template: null,
        mode: "execution",
        playbook_id: null,
        pending_action_id: null,
      },
    });
    writer.append({
      ...base,
      type: "RunFinished",
      payload: { outcome: "success", self_reported: "success", steps: 1, cost: 0, prelim_failure_tag: null },
    });
  }
  const body = {
    schemaVersion: 1,
    bundleId: "bnd-0123456789abcdef",
    keyId: "release",
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 86400000).toISOString(),
    compatibility: { minClient: "0.1.0", engineMajor: 0 },
    fixtures: [],
    candidates: [
      {
        kind: "skill",
        id: "candidate-1",
        provenance: "builtin",
        rollbackId: "rb-12345678",
        payload: { name: "返回", description: "返回上页", notes: "", app: null, steps: [{ primitive: "act.back" }] },
      },
    ],
  };
  const bundle = {
    ...body,
    signature: { algorithm: "ed25519", value: sign(null, Buffer.from(canonicalJson(body)), release.privateKey).toString("base64") },
  };
  return { dir, run, bundle, release };
}
test("灰度分组必须经签发方确认且匹配应用与安装，汇总档不发送环境对照数据", async (t) => {
  const { dir, release, bundle } = setup(t);
  const app = "com.xingin.xhs";
  writeFileSync(join(dir, "scope.json"), JSON.stringify({ app }));
  const installationId = readInstallation(join(dir, "cloud/identity.json")).anonymousId;
  const body = {
    appHash: appHashOf(app),
    bundleId: bundle.bundleId,
    revision: 1,
    arm: "control",
    keyId: "release",
    installationId,
    expires: now + 86400000,
    profiles: [{ version: "9.49.0", language: "zh", layout: "portrait" }],
  };
  const signed = (patch: object) => {
    const value = { ...body, ...patch };
    return {
      ...value,
      signature: sign(null, Buffer.from(canonicalJson(value)), release.privateKey).toString("base64"),
    };
  };
  const grants = [
    signed({ appHash: appHashOf("other.app") }),
    signed({ installationId: "wrong" }),
    { ...signed({}), revision: 2 },
  ];
  for (const [i, opportunity] of grants.entries()) {
    const result = await syncIdleFeedback(
      dir,
      "0.2.39",
      { ...cfg, mode: "samples", sinceMs: cfg.sinceMs + i },
      async () => ({ bundles: [], opportunity }),
      now,
    );
    assert.deepEqual(result.warnings, ["pull"]);
  }
  const result = await syncIdleFeedback(
    dir,
    "0.2.39",
    cfg,
    async (req) => {
      assert.ok(!req.body);
      return { bundles: [], opportunity: signed({}) };
    },
    now,
  );
  assert.deepEqual(result.warnings, []);
});

test("授权前启动的事故和仅接收档的停用不提前轮询，迟到的验证也不能晋升停用包", async (t) => {
  const { dir, bundle } = setup(t);
  const calls: string[] = [];
  const tick = (mode: IdleSyncConfig["mode"], at: number) => syncIdleFeedback(dir, "0.2.42", { ...cfg, mode }, async (req) => {
    if (req.path.includes("bundles?")) {
      calls.push("pull");
      return { bundles: [bundle] };
    }
    calls.push(JSON.parse(req.body).status);
    return { ok: true };
  }, at);
  await tick("aggregate", now);
  await tick("receive", now);
  const dirKnowledge = join(dir, "knowledge");
  const stale = KnowledgeStore.open(dirKnowledge);
  KnowledgeStore.open(dirKnowledge).suspendBuiltin(bundle.bundleId, cfg.sinceMs - 1);
  assert.deepEqual(await tick("aggregate", now + 60_000), { ran: false, reason: "not_due" });
  writeFileSync(join(dirKnowledge, "incident-start.json"), JSON.stringify(now + 1000));
  assert.deepEqual(await tick("receive", now + 60_000), { ran: false, reason: "not_due" });
  assert.deepEqual(calls, ["pull", "installed", "pull", "installed"]);
  const id = bundle.candidates[0]!.id;
  assert.equal(stale.recordBuiltinTrial(id, bundle.bundleId, "flow", "late", true, now + 2000), false);
  assert.equal(stale.promoteBuiltinCandidate(id, { now: now + 2000, bundleId: bundle.bundleId }).ok, false);
  assert.equal(stale.listBuiltinCandidates({ state: "promoted" }).length, 0);
});

test("仅接收时独立验签撤回单，同批更新格式错误仍执行有效撤回", async (t) => {
  const { dir, run, release, bundle } = setup(t);
  run(now - 500, "private");
  const config = { ...cfg, mode: "receive" as const };
  const body = { kind: "withdrawals", keyId: "release", ids: [bundle.bundleId] };
  const signature = sign(null, Buffer.from(canonicalJson(body)), release.privateKey).toString("base64");
  const calls: string[] = [];
  const tick = (at: number, proof?: string) => syncIdleFeedback(dir, "0.2.42", config, async (req) => {
    if (req.path.includes("bundles?")) {
      return proof ? { bundles: null, withdrawals: { ...body, signature: proof } } : { bundles: [bundle] };
    }
    calls.push(JSON.parse(req.body).status);
    return { ok: true };
  }, at);
  const state = () => KnowledgeStore.open(join(dir, "knowledge")).listBuiltinCandidates()[0]?.state;
  assert.equal((await tick(now)).installed, 1);
  assert.deepEqual((await tick(now + 900_000, "invalid")).warnings, ["pull"]);
  assert.equal(state(), "candidate");
  assert.deepEqual((await tick(now + 1_200_000, signature)).warnings, ["pull"]);
  assert.equal(state(), "rolled_back");
  assert.deepEqual(calls, ["installed", "reverted"]);
});

test("已被清退的旧回执不会阻止同次同步接收新包", async t => {
  const { dir, bundle, release } = setup(t);
  const config = { ...cfg, mode: "receive" as const };
  const first = await syncIdleFeedback(dir, "0.1.43", config, async req => {
    if (req.path.includes("bundles?")) return { bundles: [bundle] };
    throw new Error("offline");
  }, now);
  assert.deepEqual(first.warnings, ["receipt"]);
  const { signature, ...body } = structuredClone(bundle);
  body.bundleId = "bnd-fedcba9876543210";
  body.candidates[0]!.rollbackId = "rb-new-version";
  signature.value = sign(null, Buffer.from(canonicalJson(body)), release.privateKey).toString("base64");
  const retried = await syncIdleFeedback(dir, "0.1.43", config, async req => {
    if (req.path.includes("bundles?")) return { bundles: [{ ...body, signature }] };
    if (req.path.includes(bundle.bundleId)) return { ok: false, error: "not_in_cohort" };
    return { ok: true };
  }, now + 300_000);
  assert.equal(retried.installed, 1);
  assert.deepEqual(retried.warnings, ["receipt_expired"]);
});
test("仅统计授权后启动的任务；断网后下个窗口续传同一个包，分析周期未到也拉取", async (t) => {
  const { dir, run } = setup(t);
  run(now - 2000, "private-old");
  run(now - 500, "new-run");
  const ids: string[] = [];
  let pulls = 0;
  const send: CloudTransport = async ({ path, body }) => {
    if (path.includes("bundles?")) {
      pulls++;
      return { bundles: [] };
    }
    ids.push(JSON.parse(body).packageId);
    if (ids.length === 1) throw new Error("offline");
    return { status: "accepted", feedbackId: "fb-ok" };
  };
  const sent: string[] = [];
  const tick = (at: number) =>
    syncIdleFeedback(
      dir,
      "0.1.43",
      cfg,
      (req) => {
        if (req.body) sent.push(req.body);
        return send(req);
      },
      at,
    );
  const first = await tick(now);
  assert.equal(first.outbox?.pending, 1);
  assert.deepEqual(await tick(now + 60000), { ran: false, reason: "not_due" });
  const retry = await tick(now + 300000);
  assert.equal(retry.outbox?.sent, 1);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(pulls, 2);
  const pkg = JSON.parse(sent[0]!);
  assert.equal(pkg.stats.runs, 1);
  assert.equal(pkg.installation.clientVersion, "0.0.0", "旧轨迹的版本未知");
  assert.equal(pkg.cases, undefined);
  assert.doesNotMatch(sent.join(""), /private-old|new-run|不外发这段话/);
});
test("按任务启动版本拆分贡献，升级后不重报旧快照，汇总档隐藏应用版本", async (t) => {
  const { dir, run } = setup(t);
  const app = "com.example.demo";
  writeFileSync(join(dir, "scope.json"), JSON.stringify({ app }));
  const metadata = { target_app: app, loop_version: "0.2.39", app_environment: { version: "9.49.0", locale: "zh" } };
  run(now - 200, "old", metadata);
  run(now - 200, "new", { ...metadata, loop_version: "0.2.40" });
  run(now - 150, "changed", { ...metadata, app_environment: { version: "9.50.0", locale: "zh" } });
  run(now - 100, "demo", { ...metadata, demonstration_run_id: "human" });
  run(now - 100, "trial", { ...metadata, read_only: true });
  run(now - 100, "other", { ...metadata, target_app: "other.app" });
  const snapshots: string[] = [];
  const send: CloudTransport = async ({ path, body }) => {
    if (path.includes("bundles?")) return { bundles: [] };
    const { installation, app, stats } = JSON.parse(body);
    snapshots.push([installation.clientVersion, app.version, stats.runs].join("/"));
    return { status: "accepted", feedbackId: "fb-ok" };
  };
  for (const mode of ["samples", "aggregate"] as const) {
    snapshots.length = 0;
    for (const offset of [0, 900_000, 1_800_000, 86_400_000]) {
      const result = await syncIdleFeedback(dir, "0.2.41", { ...cfg, mode }, send, now + offset);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.outbox?.quarantine, 0);
    }
    assert.deepEqual(snapshots.sort(), mode === "samples"
      ? ["0.2.39/9.49.0/1", "0.2.39/9.50.0/1", "0.2.40/9.49.0/1"]
      : ["0.2.39//2", "0.2.40//1"]);
  }
});

test("降档不续传旧样本；没有新运行也会安装候选并在重启后补发回执", async (t) => {
  const { dir, bundle, run } = setup(t);
  run(now - 500, "new-run");
  const failed = await syncIdleFeedback(
    dir,
    "0.1.43",
    { ...cfg, mode: "samples" },
    async () => {
      throw new Error("offline");
    },
    now,
  );
  assert.equal(failed.outbox?.pending, 1);
  const requests: string[] = [];
  const tick = (at: number) =>
    syncIdleFeedback(
      dir,
      "0.1.43",
      { ...cfg, sinceMs: now },
      async (req) => {
        requests.push(req.path);
        if (req.path.includes("bundles?")) return { bundles: [bundle] };
        if (requests.length === 2) throw new Error("lost receipt");
        return { ok: true };
      },
      at,
    );
  const r = await tick(now);
  assert.equal(r.installed, 1);
  assert.deepEqual(r.warnings, ["receipt"]);
  const next = await tick(now + 300000);
  assert.equal(next.installed, 0);
  assert.deepEqual(next.warnings, []);
  assert.deepEqual(
    requests.map((p) => (p.includes("bundles?") ? "pull" : p.split("/").at(-1))),
    ["pull", "receipt", "receipt", "pull"],
  );
  assert.equal(KnowledgeStore.open(join(dir, "knowledge")).listBuiltinCandidates({ state: "candidate" }).length, 1);
});
