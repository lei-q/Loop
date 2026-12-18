import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { analyzeSummaries } from "../evolution/analyzer.ts";
import type { RunSummary } from "../evolution/telemetry.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import {
  appHashOf,
  buildCloudPackage,
  canonicalJson,
  CloudContractError,
  ed25519Signer,
  MAX_CLOUD_CASES,
  newInstallation,
  sampleIdFor,
  validateCloudPackage,
  type BuildCloudPackageInput,
  type CloudEvolutionPackage,
} from "./cloud-contract.ts";

const AT = "2026-12-16T00:00:00.000Z";
const NOW = Date.parse("2026-12-16T01:00:00.000Z");
const keyPair = generateKeyPairSync("ed25519");
const PRIVATE_PEM = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_PEM = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const PUBLIC_KEYS = { "test-key": PUBLIC_PEM };
const SIGNER = ed25519Signer("test-key", PRIVATE_PEM);
const INSTALL = newInstallation({ secret: "fixed-test-secret" });

function summary(over: Partial<RunSummary> & { runId: string }): RunSummary {
  return {
    scopeKey: "account:aaaaaaaaaaaa",
    app: "com.xingin.xhs",
    mode: "execution",
    playbookId: "pb-1",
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
    ...over,
  };
}

function runEvents(runId: string, outcome: "success" | "fail"): AnyTrajectoryEvent[] {
  const ev = (type: string, payload: Record<string, unknown>) =>
    ({
      event_id: `${runId}-${type}`,
      schema_version: 1,
      type,
      run_id: runId,
      seq: 1,
      ts: AT,
      scope: { kind: "account", account_id: "acct-123" },
      device_id: "SERIAL-ABC",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload,
    }) as unknown as AnyTrajectoryEvent;
  return [
    ev("RunStarted", { trigger: "user", task_template: "搜索“{参数}”", task_text: "搜索“露营装备” 联系 13812345678 @小明", mode: "execution", playbook_id: "pb-1", pending_action_id: null }),
    ev("ObservationTaken", { package: "com.xingin.xhs", activity: "A", fingerprint: "fp-1", frame: { sha256: "deadbeef", kind: "png", bytes: 1 }, tree: { sha256: "feedface", kind: "xml", bytes: 1 } }),
    ev("ActionRequested", { primitive: "act.tap", channel: "L1", args: { text: "露营装备", x: 100 }, target: { text: "搜索" }, via_skill: null, inverse: null }),
    ev("ModelCalled", { role: "execution_decision", model: "m", input_refs: [{ sha256: "deadbeef", kind: "png", bytes: 1 }], input_summary: "含隐私的摘要", output: "模型输出原文", tokens: { input: 1, output: 1 }, cost: 0.01, latency_ms: 1, timed_out: false }),
    ev("RunFinished", { outcome, self_reported: outcome, steps: 1, cost: 0.01, prelim_failure_tag: outcome === "fail" ? "perception" : null }),
  ];
}

function baseInput(over: Partial<BuildCloudPackageInput> = {}): BuildCloudPackageInput {
  const runs = [summary({ runId: "f1" })];
  const analysis = analyzeSummaries(runs, AT);
  return {
    createdAt: AT,
    installation: { anonymousId: INSTALL.anonymousId, clientVersion: "0.1.43", engineVersion: "0.1.43", platform: "darwin" },
    consent: { mode: "aggregate", policyVersion: "2026-12-16" },
    sampleWindow: { from: AT, to: AT, runCount: 1 },
    scope: "global",
    stats: analysis.snapshot,
    failureClusters: analysis.failureClusters,
    installationSecret: INSTALL.secret,
    signer: SIGNER,
    ...over,
  };
}

function expectRejected(pkg: CloudEvolutionPackage, code: string, opts: { now?: number; publicKeys?: Record<string, string>; maxBytes?: number; requireSignature?: boolean } = {}) {
  const r = validateCloudPackage(pkg, { now: NOW, publicKeys: PUBLIC_KEYS, ...opts });
  assert.equal(r.ok, false, `应拒绝 ${code}`);
  if (!r.ok) assert.equal(r.code, code, r.reason);
}

describe("云端大回流契约（Task 8）", () => {
  test("aggregate 包字段齐全、app 只出现哈希、无原始 app/手机号/账号/设备序列号，校验通过", () => {
    const pkg = buildCloudPackage(baseInput({ cases: [{ runId: "f1", events: runEvents("f1", "fail"), outcome: "fail" }] }));
    assert.equal(pkg.schemaVersion, 1);
    assert.match(pkg.packageId, /^pkg-[0-9a-f]{20}$/);
    assert.match(pkg.installation.anonymousId, /^anon-[0-9a-f]{24}$/);
    assert.equal(pkg.installation.clientVersion, "0.1.43");
    assert.equal(pkg.installation.engineVersion, "0.1.43");
    assert.equal(pkg.installation.platform, "darwin");
    assert.deepEqual(pkg.consent, { mode: "aggregate", policyVersion: "2026-12-16" });
    assert.equal(pkg.createdAt, AT);
    assert.deepEqual(pkg.sampleWindow, { from: AT, to: AT, runCount: 1 });
    assert.equal(pkg.scope, "global");
    assert.equal(pkg.app, null);
    assert.equal(pkg.cases, undefined, "aggregate 模式不带案例");
    assert.ok(pkg.stats.byApp[appHashOf("com.xingin.xhs")], "byApp 用哈希后的 app");
    assert.equal(pkg.failureClusters[0]!.app, appHashOf("com.xingin.xhs"));
    assert.equal(pkg.integrity.algorithm, "sha256");
    assert.match(pkg.integrity.digest, /^[0-9a-f]{64}$/);
    assert.equal(pkg.integrity.signature?.algorithm, "ed25519");
    assert.equal(pkg.integrity.signature?.keyId, "test-key");
    const text = JSON.stringify(pkg);
    for (const forbidden of ["com.xingin.xhs", "13812345678", "@小明", "acct-123", "SERIAL-ABC", "露营装备", INSTALL.secret]) {
      assert.ok(!text.includes(forbidden), `云端包不应出现 ${forbidden}`);
    }
    assert.deepEqual(validateCloudPackage(pkg, { now: NOW, publicKeys: PUBLIC_KEYS }), { ok: true });
  });

  test("samples 包带统一案例字段，动作参数与对象值参数化、证据剥离、作用域匿名", () => {
    const pkg = buildCloudPackage(
      baseInput({
        consent: { mode: "samples", policyVersion: "2026-12-16" },
        knowledgeVersion: "kv-7",
        cases: [
          { runId: "f1", events: runEvents("f1", "fail"), outcome: "fail", failureTag: "perception", playbookFingerprint: "pb-1" },
          { runId: "s1", events: runEvents("s1", "success"), outcome: "success", failureTag: null, rootOperation: null },
        ],
      }),
    );
    assert.equal(pkg.cases?.length, 2);
    const first = pkg.cases![0]!;
    assert.match(first.sampleId, /^smp-[0-9a-f]{24}$/);
    assert.equal(first.outcome, "fail");
    assert.deepEqual(first.expected, { outcome: "fail" });
    assert.equal(first.failureTag, "perception");
    assert.equal(first.rootOperation, "act.tap", "缺省从动作原语推出固定原语名");
    assert.match(first.playbookFingerprint!, /^ref-[a-f0-9]{24}$/);
    assert.notEqual(first.runId, "f1");
    assert.equal(first.knowledgeVersion, "kv-7");
    assert.equal(pkg.cases![1]!.rootOperation, null);

    const started = first.events.find((e) => e.type === "RunStarted")!;
    assert.equal(started.type === "RunStarted" ? started.payload.task_text : "x", "{{参数}}");
    const obs = first.events.find((e) => e.type === "ObservationTaken")!;
    assert.equal(obs.type === "ObservationTaken" ? "frame" in obs.payload : true, false, "截图引用键被去掉");
    assert.equal(obs.type === "ObservationTaken" ? "tree" in obs.payload : true, false, "控件树引用键被去掉");
    assert.equal(obs.type === "ObservationTaken" ? obs.payload.package : "x", appHashOf("com.xingin.xhs"), "事件里的 app 也换成哈希");
    const mc = first.events.find((e) => e.type === "ModelCalled")!;
    assert.equal(mc.type === "ModelCalled" ? "input_refs" in mc.payload : true, false);
    assert.equal(mc.type === "ModelCalled" ? mc.payload.output : "x", "");
    assert.equal(mc.type === "ModelCalled" ? mc.payload.input_summary : "x", "");
    const act = first.events.find((e) => e.type === "ActionRequested")!;
    assert.equal(act.type === "ActionRequested" ? act.payload.args["text"] : "x", "{{参数}}");
    assert.equal(act.type === "ActionRequested" ? act.payload.args["x"] : "x", 100, "非文本参数保留");
    assert.deepEqual(first.events[0]!.scope, { kind: "user" });
    assert.equal("device_id" in (first.events[0] as unknown as Record<string, unknown>), false, "设备序列号键被去掉");

    const text = JSON.stringify(pkg);
    for (const forbidden of ["露营装备", "含隐私的摘要", "模型输出原文", "deadbeef", "feedface", "13812345678", "@小明", "acct-123", "SERIAL-ABC", "com.xingin.xhs"]) {
      assert.ok(!text.includes(forbidden), `samples 包不应出现 ${forbidden}`);
    }
    assert.deepEqual(validateCloudPackage(pkg, { now: NOW, publicKeys: PUBLIC_KEYS }), { ok: true });
  });

  test("安装标识与样本 ID：匿名不可逆、密钥不上传、同一运行稳定、换密钥即变", () => {
    const a = newInstallation();
    const b = newInstallation();
    assert.match(a.anonymousId, /^anon-[0-9a-f]{24}$/);
    assert.notEqual(a.anonymousId, b.anonymousId);
    assert.ok(!a.anonymousId.includes(a.secret));
    assert.equal(newInstallation({ secret: "fixed-test-secret" }).anonymousId, INSTALL.anonymousId);

    const events = runEvents("f1", "fail");
    const id1 = sampleIdFor("secret-a", "f1", "global", events);
    const id2 = sampleIdFor("secret-a", "f1", "global", events);
    const id3 = sampleIdFor("secret-b", "f1", "global", events);
    const id4 = sampleIdFor("secret-a", "f1", "app", events);
    assert.equal(id1, id2);
    assert.notEqual(id1, id3);
    assert.notEqual(id1, id4);
    assert.match(id1, /^smp-[0-9a-f]{24}$/);
  });

  test("samples 超过上限时截断，失败样本优先", () => {
    const cases = Array.from({ length: MAX_CLOUD_CASES + 3 }, (_, i) => ({
      runId: `r${i}`,
      events: runEvents(`r${i}`, i === 0 ? "success" : "fail"),
      outcome: (i === 0 ? "success" : "fail") as "success" | "fail",
    }));
    const pkg = buildCloudPackage(baseInput({ consent: { mode: "samples", policyVersion: "2026-12-16" }, cases }));
    assert.equal(pkg.cases?.length, MAX_CLOUD_CASES);
    assert.equal(pkg.cases![0]!.outcome, "fail", "失败样本排在前面");
  });

  test("app 作用域带包名哈希；关闭同意不生成包", () => {
    const pkg = buildCloudPackage(
      baseInput({
        scope: "app",
        app: { packageName: "com.xingin.xhs", version: "8.1.0" },
        consent: { mode: "aggregate", policyVersion: "2026-12-16" },
      }),
    );
    assert.deepEqual(pkg.app, { packageHash: appHashOf("com.xingin.xhs"), version: "8.1.0" });
    assert.deepEqual(validateCloudPackage(pkg, { now: NOW, publicKeys: PUBLIC_KEYS }), { ok: true });
    assert.throws(
      () => buildCloudPackage(baseInput({ consent: { mode: "off", policyVersion: "2026-12-16" } })),
      (e: unknown) => e instanceof CloudContractError && e.code === "consent_off",
    );
  });

  test("出站规则：schema/大小/allowlist/时钟/PII/哈希/参数化/摘要/签名 全部拒绝", () => {
    const good = buildCloudPackage(baseInput());
    expectRejected({ ...good, schemaVersion: 2 as unknown as 1 }, "schema_version");
    expectRejected({ ...good, extra: true } as unknown as CloudEvolutionPackage, "field_not_allowed");
    expectRejected(good, "too_large", { maxBytes: 10 });

    expectRejected(good, "clock_skew", { now: Date.parse(AT) - 20 * 60 * 1000 });
    expectRejected(good, "expired", { now: Date.parse(AT) + 31 * 24 * 60 * 60 * 1000 });

    const pii = structuredClone(good);
    (pii.failureClusters[0] as unknown as { key: string }).key = "perception|13812345678";
    expectRejected(pii, "pii_residual");

    const rawApp = structuredClone(good);
    rawApp.stats.byApp = { "com.xingin.xhs": { runs: 1, success: 0, failure: 1 } };
    expectRejected(rawApp, "bad_app_hash");

    const off = structuredClone(good);
    off.consent.mode = "off";
    expectRejected(off, "consent_off");

    const badInstall = structuredClone(good);
    badInstall.installation.anonymousId = "SERIAL-ABC";
    expectRejected(badInstall, "bad_installation");

    const badPlatform = structuredClone(good);
    badPlatform.installation.platform = "solaris";
    expectRejected(badPlatform, "bad_platform");

    const aggregateWithCases = buildCloudPackage(
      baseInput({ consent: { mode: "samples", policyVersion: "2026-12-16" }, cases: [{ runId: "f1", events: runEvents("f1", "fail"), outcome: "fail" }] }),
    );
    aggregateWithCases.consent.mode = "aggregate";
    expectRejected(aggregateWithCases, "cases_not_allowed");

    const samples = buildCloudPackage(
      baseInput({ consent: { mode: "samples", policyVersion: "2026-12-16" }, cases: [{ runId: "f1", events: runEvents("f1", "fail"), outcome: "fail" }] }),
    );
    const evidence = structuredClone(samples);
    const obs = evidence.cases![0]!.events.find((e) => e.type === "ObservationTaken")!;
    (obs.payload as unknown as { frame: unknown }).frame = { sha256: "deadbeef", kind: "png", bytes: 1 };
    expectRejected(evidence, "forbidden_field");

    const forbiddenKey = structuredClone(samples);
    (forbiddenKey.cases![0]!.events[0] as unknown as Record<string, unknown>)["device_id"] = "SERIAL-ABC";
    expectRejected(forbiddenKey, "forbidden_field");

    const unparameterized = structuredClone(samples);
    const act = unparameterized.cases![0]!.events.find((e) => e.type === "ActionRequested")!;
    if (act.type === "ActionRequested") (act.payload.args as Record<string, unknown>)["text"] = "露营装备";
    expectRejected(unparameterized, "bad_case");

    const tampered = structuredClone(good);
    tampered.stats.runs = 99;
    expectRejected(tampered, "bad_digest");

    const unsigned = structuredClone(good);
    delete unsigned.integrity.signature;
    expectRejected(unsigned, "unsigned");

    const unknownKey = structuredClone(good);
    unknownKey.integrity.signature!.keyId = "other-key";
    expectRejected(unknownKey, "unknown_key");

    const badSig = structuredClone(good);
    badSig.integrity.signature!.value = Buffer.from("not a signature").toString("base64");
    expectRejected(badSig, "bad_signature");
  });

  test("规范 JSON 与摘要对字段顺序不敏感", () => {
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
    const good = buildCloudPackage(baseInput());
    const reordered = Object.fromEntries(Object.entries(good).reverse()) as CloudEvolutionPackage;
    assert.deepEqual(validateCloudPackage(reordered, { now: NOW, publicKeys: PUBLIC_KEYS }), { ok: true });
  });

  test("合成 fixture：accepted 通过；rejected-pii 被拒；duplicate 与 accepted 同 packageId 且合法", () => {
    const dir = join(import.meta.dirname, "fixtures");
    const keys = JSON.parse(readFileSync(join(dir, "test-keys.json"), "utf8")) as { publicKeyPem: string };
    const pub = { "fixture-key": keys.publicKeyPem };
    const fixtureNow = Date.parse("2026-12-16T01:00:00.000Z");
    const accepted = JSON.parse(readFileSync(join(dir, "cloud-accepted.json"), "utf8")) as CloudEvolutionPackage;
    assert.deepEqual(validateCloudPackage(accepted, { now: fixtureNow, publicKeys: pub }), { ok: true });

    const rejected = JSON.parse(readFileSync(join(dir, "cloud-rejected-pii.json"), "utf8")) as CloudEvolutionPackage;
    const r = validateCloudPackage(rejected, { now: fixtureNow, publicKeys: pub });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "pii_residual");

    const duplicate = JSON.parse(readFileSync(join(dir, "cloud-duplicate.json"), "utf8")) as CloudEvolutionPackage;
    assert.equal(duplicate.packageId, accepted.packageId, "duplicate fixture 与 accepted 是同一个包的重试");
    assert.deepEqual(validateCloudPackage(duplicate, { now: fixtureNow, publicKeys: pub }), { ok: true });
  });
});
