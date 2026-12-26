import { calibrateNavigation, isHoldout } from "./calibration.ts";
import { spawnSync } from "node:child_process";
import { privacyScan } from "./validate.ts";
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { analyzeSummaries } from "../../engine/src/evolution/analyzer.ts";
import { feedbackSnapshots } from "../../engine/src/evolution/cycle.ts";
import { summarizeRun, type RunSummary } from "../../engine/src/evolution/telemetry.ts";
import { checkBundleSafety, verifyBuiltinBundle } from "../../engine/src/feedback/builtin-bundle.ts";
import { syncIdleFeedback, type CloudTransport } from "../../engine/src/feedback/idle-sync.ts";
import { eligibleSkills } from "../../engine/src/feedback/skill-trial.ts";
import { KnowledgeStore } from "../../engine/src/knowledge/store.ts";
import { TrajectoryWriter } from "../../engine/src/trajectory/writer.ts";
import {
  buildCloudPackageFromTelemetry,
  ed25519Signer,
  newInstallation,
  validateCloudPackage,
  type CloudEvolutionPackage,
} from "../../engine/src/feedback/cloud-contract.ts";
import { buildTelemetryPackage, type TelemetryPackage } from "../../engine/src/feedback/telemetry.ts";
import type { AnyTrajectoryEvent } from "../../engine/src/trajectory/events.ts";
import { appHashOf, canonicalJson, packageDigest, shortHash, signEd25519 } from "./protocol.ts";
import { EvolutionCloudService, type CloudServiceConfig } from "./service.ts";
import { CloudStore } from "./store.ts";
import { CloudOutbox } from "../../engine/src/feedback/cloud-outbox.ts";

const AT = "2026-12-17T02:00:00.000Z";
const NOW = Date.parse("2026-12-17T03:00:00.000Z");
const APP = "com.example.demo";

const cloudKeys = generateKeyPairSync("ed25519");
const CLOUD_PRIVATE = cloudKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const CLOUD_PUBLIC = cloudKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const CLOUD_KEY_ID = "cloud-bundle-test";

interface Install {
  anonymousId: string;
  secret: string;
  keyId: string;
  privatePem: string;
  publicPem: string;
}

function newInstall(): Install {
  const inst = newInstallation();
  const kp = generateKeyPairSync("ed25519");
  return {
    anonymousId: inst.anonymousId,
    secret: inst.secret,
    keyId: `inst-${inst.anonymousId.slice(5, 13)}`,
    privatePem: kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: kp.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function ev(runId: string, type: string, payload: Record<string, unknown>): AnyTrajectoryEvent {
  return {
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
  } as unknown as AnyTrajectoryEvent;
}

function successEvents(runId: string): AnyTrajectoryEvent[] {
  return [
    ev(runId, "RunStarted", {
      trigger: "user",
      task_template: "打开设置",
      task_text: "打开设置",
      mode: "execution",
      playbook_id: null,
      pending_action_id: null,
    }),
    ev(runId, "ObservationTaken", { package: APP, activity: "A", fingerprint: "fp-1", frame: null, tree: null }),
    ev(runId, "ActionRequested", {
      primitive: "act.tap",
      channel: "L1",
      args: {},
      target: { text: "设置" },
      via_skill: null,
      inverse: null,
    }),
    ev(runId, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 10 }),
    ev(runId, "ActionRequested", { primitive: "act.back", channel: "L1", args: {}, target: null, via_skill: null, inverse: null }),
    ev(runId, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 10 }),
    ev(runId, "RunFinished", { outcome: "success", self_reported: "success", steps: 2, cost: 0.01, prelim_failure_tag: null }),
  ];
}

function failureEvents(runId: string, tag = "perception"): AnyTrajectoryEvent[] {
  return [
    ev(runId, "RunStarted", {
      trigger: "user",
      task_template: "打开设置",
      task_text: "打开设置",
      mode: "execution",
      playbook_id: null,
      pending_action_id: null,
    }),
    ev(runId, "ObservationTaken", { package: APP, activity: "A", fingerprint: "fp-1", frame: null, tree: null }),
    ev(runId, "ActionRequested", {
      primitive: "act.tap",
      channel: "L1",
      args: {},
      target: { text: "设置" },
      via_skill: null,
      inverse: null,
    }),
    ev(runId, "RunFinished", { outcome: "fail", self_reported: "fail", steps: 1, cost: 0.01, prelim_failure_tag: tag }),
  ];
}

function summary(runId: string, outcome: "success" | "fail", failureTag: RunSummary["failureTag"], playbookId: string | null): RunSummary {
  return {
    runId,
    scopeKey: "account:aaaaaaaaaaaa",
    app: APP,
    mode: "execution",
    playbookId,
    outcome,
    failureTag,
    modelCalls: 1,
    modelTimeouts: 0,
    actionCount: 2,
    actionFailures: 0,
    guardBlocks: 0,
    assistance: { security: 0, knowledge: 0, clarify: 0 },
    cost: 0.01,
    steps: 2,
    changedActions: 2,
    at: AT,
  };
}

function telemetryFor(prefix: string, createdAt = AT, failures = 3): TelemetryPackage {
  const summaries: RunSummary[] = [summary(`${prefix}-s1`, "success", null, null)];
  const runs: Array<{ runId: string; events: readonly AnyTrajectoryEvent[]; outcome: "success" | "fail" }> = [
    { runId: `${prefix}-s1`, events: successEvents(`${prefix}-s1`), outcome: "success" },
  ];
  for (let i = 0; i < failures; i++) {
    const id = `${prefix}-f${i + 1}`;
    summaries.push(summary(id, "fail", "perception", null));
    runs.push({ runId: id, events: failureEvents(id), outcome: "fail" });
  }
  const analysis = analyzeSummaries(summaries, AT);
  return buildTelemetryPackage({ analysis, runs, createdAt });
}

function pkgFor(
  install: Install,
  prefix: string,
  opts: { createdAt?: string; consent?: "samples" | "aggregate"; failures?: number; app?: string; engineVersion?: string } = {},
): CloudEvolutionPackage {
  const telemetry = telemetryFor(prefix, opts.createdAt ?? AT, opts.failures ?? 3);
  return buildCloudPackageFromTelemetry({
    telemetry: opts.app ? JSON.parse(JSON.stringify(telemetry).replaceAll(APP, opts.app)) : telemetry,
    ...(opts.app ? { scope: "app", app: { packageName: opts.app, version: "2.0.0" } } : {}),
    installation: { anonymousId: install.anonymousId, clientVersion: "0.1.43", engineVersion: opts.engineVersion ?? "0.1.43", platform: "darwin" },
    consent: { mode: opts.consent ?? "samples", policyVersion: "2026-12-16" },
    installationSecret: install.secret,
    signer: ed25519Signer(install.keyId, createPrivateKey(install.privatePem)),
  });
}

function makeService(installs: Install[], extra: Partial<CloudServiceConfig> = {}): EvolutionCloudService {
  const clientPublicKeys: Record<string, string> = {};
  for (const i of installs) clientPublicKeys[i.keyId] = i.publicPem;
  return new EvolutionCloudService({
    dataDir: mkdtempSync(join(tmpdir(), "loop-cloud-")),
    clientPublicKeys,
    clientInstallations: Object.fromEntries(installs.map((i) => [i.keyId, i.anonymousId])),
    bundleKeyId: CLOUD_KEY_ID,
    bundlePrivateKeyPem: CLOUD_PRIVATE,
    now: () => NOW,
    ...extra,
  });
}

function ingest(service: EvolutionCloudService, pkg: CloudEvolutionPackage, headers: Record<string, string> = {}) {
  return service.ingest({
    headers: {
      "x-protocol-version": "1",
      "x-package-id": pkg.packageId,
      "x-client-key-id": pkg.integrity.signature?.keyId ?? "",
      "x-content-digest": pkg.integrity.digest,
      "x-signature": pkg.integrity.signature?.value ?? "",
      ...headers,
    },
    rawBody: JSON.stringify(pkg),
  });
}

function resign(pkg: CloudEvolutionPackage, install: Install): CloudEvolutionPackage {
  const digest = packageDigest(pkg);
  return {
    ...pkg,
    integrity: {
      algorithm: "sha256",
      digest,
      signature: { algorithm: "ed25519", keyId: install.keyId, value: signEd25519(install.privatePem, Buffer.from(digest, "utf8")) },
    },
  };
}

type SearchResult = "entered" | "other_landing" | "unchanged" | "recovered" | "environment" | "later_failure";

function searchRuns(results: SearchResult[], version: string) {
  return results.map((result, index) => {
    const runId = "search-" + index;
    const outcome = result === "entered" || result === "other_landing" || result === "recovered" ? "success" as const : "fail" as const;
    const tag: RunSummary["failureTag"] = result === "environment" ? "environment" : outcome === "fail" ? "perception" : null;
    const frame = (key: string, input: boolean) => ev(runId, "ObservationTaken", {
      package: APP, fingerprint: key.repeat(16), screen_visible: true,
      features: { anchors: ["搜索"], containers: [], input, layout: "portrait", dynamic: false },
    });
    const tap = (id: string, changed: boolean) => [
      { ...ev(runId, "ActionRequested", { primitive: "act.tap", target: { text: "搜索" }, args: {} }), event_id: id },
      { ...ev(runId, "GuardDecided", { verdict: "allow", risk_tier: "R0" }), causation_id: id },
      { ...ev(runId, "ActionExecuted", { ok: true, screen_changed: changed }), causation_id: id },
    ];
    const direct = result === "entered" || result === "other_landing" || result === "later_failure";
    const events = [
      ev(runId, "RunStarted", { trigger: "user", origin: "chat", task_text: "搜索私人关键词", target_app: APP,
        app_environment: { version, locale: "zh-CN" } }),
      frame("a", false), ...tap("first", direct || result === "recovered"),
      ...(result === "recovered" ? [frame("b", false), ...tap("second", true)] : []),
      outcome === "success" || direct ? frame(result === "other_landing" ? "d" : "c", true) : frame("a", false),
      ev(runId, "RunFinished", { outcome, cost: 0, verification: outcome === "success" ? "passed" : "failed", prelim_failure_tag: tag }),
    ];
    return { runId, outcome, events, tag };
  });
}

function searchPackage(client: Install, results: SearchResult[], version = "9.49.0") {
  const runs = searchRuns(results, version);
  const analysis = analyzeSummaries(runs.map(r => summary(r.runId, r.outcome, r.tag, null)), AT);
  return buildCloudPackageFromTelemetry({
    telemetry: buildTelemetryPackage({ analysis, runs, createdAt: AT }),
    installation: { anonymousId: client.anonymousId, clientVersion: "0.2.39", engineVersion: "0.2.39", platform: "darwin" },
    consent: { mode: "samples", policyVersion: "2026-12-16" },
    installationSecret: client.secret, signer: ed25519Signer(client.keyId, client.privatePem),
  });
}

function searchSnapshot(client: Install, results: SearchResult[], version = "9.49.0") {
  const rows = searchRuns(results, version).map(({ runId, events }) => ({
    events,
    summary: summarizeRun({ runId, events })!,
  }));
  const { telemetry } = feedbackSnapshots([...rows, rows[0]!], APP, true, NOW)[0]!;
  return {
    telemetry,
    scope: "app" as const,
    app: { packageName: APP, version },
    installation: {
      anonymousId: client.anonymousId,
      clientVersion: "0.2.39",
      engineVersion: "0.2.39",
      platform: "darwin",
    },
    consent: { mode: "samples" as const, policyVersion: "2026-12-16" },
    installationSecret: client.secret,
    signer: ed25519Signer(client.keyId, client.privatePem),
  };
}

function calibrationClients(trainingCount: number, holdoutCount: number) {
  const ids = Array.from({ length: 100 }, (_, i) => "anon-" + i.toString(16).padStart(24, "0"));
  const create = (anonymousId: string) => ({ ...newInstall(), anonymousId });
  return {
    training: ids.filter(id => !isHoldout(id)).slice(0, trainingCount).map(create),
    holdout: ids.filter(isHoldout).slice(0, holdoutCount).map(create),
  };
}

describe("云端服务：校验、隐私门、幂等与限额", () => {
  test("按抽样前入口次数等权，遗漏的恢复反例计入分母，计数不能独立提名或续发", (t) => {
    const a = newInstall(),
      b = newInstall(),
      c = newInstall();
    const service = makeService([a, b, c]);
    t.after(() => service.close());
    const entered = Array<SearchResult>(9).fill("entered");
    const first = buildCloudPackageFromTelemetry(searchSnapshot(a, [...entered, "unchanged"]));
    assert.equal(first.stats.runs, 10);
    assert.equal(first.cases?.length, 4);
    assert.doesNotMatch(JSON.stringify(first), /私人关键词|com.example.demo|SERIAL-ABC|search-0/);
    assert.equal(ingest(service, first).body.status, "accepted");
    assert.equal(ingest(service, first).body.status, "duplicate");
    const second = buildCloudPackageFromTelemetry(searchSnapshot(b, [...entered, "recovered"]));
    assert.equal(second.cases?.length, 3);
    assert.equal(second.stats.success, 10);
    assert.equal(ingest(service, second).body.status, "accepted");
    const active = service.status().aggregate!;
    const draft = active.skills.find((s) => s.navigation)!;
    assert.equal(draft.successRate, 0.9);
    assert.deepEqual([draft.successRuns, draft.failRuns, draft.failedInstalls, draft.status], [18, 2, 2, "candidate"]);
    assert.deepEqual(active.navigationIssues[0]?.reasons, { unchanged: 1, missing_input: 1 });
    assert.equal(draft.sampleEvents.length, 2);
    const extra = buildCloudPackageFromTelemetry(searchSnapshot(c, ["entered", "unchanged", "unchanged"]));
    delete extra.cases;
    assert.equal(ingest(service, resign(extra, c)).body.status, "accepted");
    const weaker = service.status().aggregate!.skills.find((s) => s.navigation)!;
    assert.equal(weaker.successRate, (0.9 + 0.9 + 1 / 3) / 3);
    assert.equal(weaker.status, "observing");
    assert.equal(weaker.installs.length, 2);
    assert.equal(weaker.evidenceAt[c.anonymousId], undefined);
    const expired = service.rebuild(NOW + 14 * 86400000).aggregate;
    assert.equal(expired.navigationIssues.length, 0);
    assert.equal(expired.skills.length, 0);
    assert.equal(expired.totals.runs, 23);
  });

  test("离线校准只读使用最新样本计数，留出安装独立且全负例仍计分，撤销后重算", (t) => {
    const { training, holdout: check } = calibrationClients(2, 2);
    const old = newInstall();
    const dataDir = mkdtempSync(join(tmpdir(), "loop-baseline-"));
    const service = makeService([...training, ...check, old], { dataDir });
    t.after(() => service.close());
    const path = join(dataDir, "evolution.sqlite");
    const options = { now: NOW, minInstalls: 2, minCandidateRate: 0.9, minHoldout: 2, targetRate: 0.95 };
    const measure = () => calibrateNavigation(path, options);
    const submit = (client: Install, results: SearchResult[], version?: string) => {
      const pkg = buildCloudPackageFromTelemetry(searchSnapshot(client, results, version));
      assert.equal(ingest(service, pkg).body.status, "accepted");
    };
    assert.equal(ingest(service, searchPackage(old, ["entered"])).body.status, "accepted");
    submit(training[0]!, ["entered"]);
    submit(check[0]!, ["entered"]);
    assert.equal(measure().selected, 0);
    submit(training[1]!, ["entered"]);
    submit(check[1]!, ["entered"], "9.50.0");
    assert.equal(measure().results[0]?.status, "insufficient");
    submit(check[1]!, ["unchanged", "unchanged"]);
    const report = measure();
    assert.equal(report.excluded, 1);
    assert.equal(report.results[0]?.status, "below_target");
    assert.deepEqual(report.results[0]?.holdout, { success: 1, failure: 2, otherLandings: 0, installs: 2, rate: 0.5 });
    assert.equal(report.results[0]?.discovery.rate, 1);
    submit(check[1]!, ["entered"]);
    const latest = measure();
    assert.equal(latest.results[0]?.status, "meets_target");
    assert.equal(latest.results[0]?.holdout.failure, 0);
    assert.equal(latest.snapshots, report.snapshots);
    const before = service.auditLog();
    const cli = () =>
      spawnSync(
        process.execPath,
        ["scripts/calibrate-navigation.ts", path, "2", "0.9", "2", "0.95", new Date(NOW).toISOString()],
        { cwd: new URL("../", import.meta.url), encoding: "utf8" },
      );
    const result = cli();
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), latest);
    assert.doesNotMatch(result.stdout, /anon-|ref-|smp-|nav-|page-|搜索|com.example/);
    assert.deepEqual(service.auditLog(), before);
    assert.ok(service.eraseFeedback(check[1]!.keyId, check[1]!.anonymousId, NOW).ok);
    assert.equal(measure().results[0]?.status, "insufficient");
    assert.equal(cli().status, 2);
    assert.equal(calibrateNavigation(path, { ...options, now: NOW + 14 * 86400000 }).selected, 0);
    assert.throws(() => calibrateNavigation(path, { ...options, minHoldout: 1 }), /最低安装数/);
  });

  test("相同入口的两种落点不能各算全胜，旧版回放也按候选落点等权计分", (t) => {
    const clients = [newInstall(), newInstall()];
    const service = makeService(clients);
    t.after(() => service.close());
    for (const client of clients) {
      const packet = searchPackage(client, ["entered", "other_landing"]);
      assert.equal(ingest(service, packet).body.status, "accepted");
    }
    const { aggregate, bundles } = service.status();
    assert.equal(aggregate!.totals.success, 4);
    assert.equal(aggregate!.totals.failure, 0);
    assert.equal(aggregate!.skills.length, 2);
    for (const skill of aggregate!.skills) {
      assert.deepEqual([skill.successRuns, skill.failRuns, skill.otherLandings, skill.successRate], [2, 0, 2, 0.5]);
      assert.equal(skill.status, "observing");
    }
    assert.equal(bundles, 0);
  });

  test("留出安装只到达其他页面时也进入分母，计数不依赖抽中的回放", (t) => {
    const { training, holdout } = calibrationClients(2, 2);
    const service = makeService([...training, ...holdout]);
    t.after(() => service.close());
    const submit = (client: Install, results: SearchResult[], countsOnly = false) => {
      const packet = buildCloudPackageFromTelemetry(searchSnapshot(client, results));
      if (countsOnly) delete packet.cases;
      assert.equal(ingest(service, resign(packet, client)).body.status, "accepted");
    };
    for (const client of training) submit(client, ["entered"]);
    submit(holdout[0]!, ["entered", "entered", "other_landing", "unchanged"]);
    submit(holdout[1]!, ["other_landing"], true);
    const options = { now: NOW, minInstalls: 2, minCandidateRate: 0.9, minHoldout: 2, targetRate: 0.8 };
    const measure = () => calibrateNavigation(join(service.dataDir, "evolution.sqlite"), options);
    const first = measure().results[0]!;
    assert.equal(first.status, "below_target");
    assert.deepEqual(first.holdout, { installs: 2, success: 2, failure: 1, otherLandings: 2, rate: 0.25 });
    submit(holdout[1]!, ["entered"], true);
    assert.deepEqual(measure().results[0]!.holdout, { installs: 2, success: 3, failure: 1, otherLandings: 1, rate: 0.75 });
  });

  test("多个安装恰好达到候选及留出门槛时通过，略高的门槛仍能拦截", (t) => {
    const { training, holdout } = calibrationClients(6, 3);
    const service = makeService([...training, ...holdout]);
    t.after(() => service.close());
    for (const client of [...training, ...holdout]) {
      const correct = training.includes(client) ? 4 : 19;
      const input = searchSnapshot(client, [...Array<SearchResult>(correct).fill("entered"), "other_landing"]);
      assert.equal(ingest(service, buildCloudPackageFromTelemetry(input)).body.status, "accepted");
    }
    const options = { now: NOW, minInstalls: 6, minCandidateRate: 0.8, minHoldout: 3, targetRate: 0.95 };
    const path = join(service.dataDir, "evolution.sqlite");
    assert.equal(calibrateNavigation(path, options).results[0]?.status, "meets_target");
    assert.equal(calibrateNavigation(path, { ...options, minCandidateRate: 0.800000001 }).selected, 0);
    assert.equal(calibrateNavigation(path, { ...options, targetRate: 0.950000001 }).results[0]?.status, "below_target");
  });

  test("微信旧样本在断网续传时隔离，历史库重算只保留任务分母，新版搜索可提名", async (t) => {
    const clients = [newInstall(), newInstall()];
    const root = mkdtempSync(join(tmpdir(), "wx-baseline-"));
    const dataDir = join(root, "cloud");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const app = "com.tencent.mm";
    const packet = (client: Install) => {
      const run = searchRuns(["entered"], "8.0.80")[0]!;
      for (const event of run.events) {
        if (event.type === "RunStarted") {
          event.payload.target_app = app;
          event.payload.knowledge_version = "kv-2";
        }
        if (event.type === "ObservationTaken") event.payload.package = app;
      }
      const { telemetry } = feedbackSnapshots([{ events: run.events, summary: summarizeRun(run)! }], app, true, NOW)[0]!;
      return buildCloudPackageFromTelemetry({ ...searchSnapshot(client, ["entered"]), telemetry,
        app: { packageName: app, version: "8.0.80" } });
    };
    const oldPackets = clients.map(client => {
      const old = packet(client);
      old.cases![0]!.knowledgeVersion = "kv-1";
      delete old.stats.navigationCounts;
      old.packageId = "pkg-" + shortHash(client.anonymousId, 20);
      return resign(old, client);
    });
    // 构造升级前已经签发的历史快照和在发包，首次拉取前应重新核对其证据。
    const seed = makeService(clients, { dataDir: join(root, "seed") });
    for (const client of clients) assert.equal(ingest(seed, packet(client)).body.status, "accepted");
    const stale = seed.status().aggregate!;
    const skill = stale.skills[0]!;
    skill.knowledgeVersion = "kv-1";
    stale.navigationPolicy.wechatBaseline = "kv-1";
    const bundle = seed.bundleRecords()[0]!;
    seed.close();
    const store = new CloudStore(dataDir);
    store.saveAggregate(stale);
    store.saveBundle({ bundleId: bundle.bundleId, bundle, createdAt: AT,
      routes: { [skill.id]: { group: skill.group, knowledgeVersion: "kv-1" } } });
    store.saveRelease({ bundleId: bundle.bundleId, stage: "live", percent: 100, revision: 3, at: AT });
    for (const old of oldPackets) {
      store.appendPackage({ pkg: old, installationId: old.installation.anonymousId, packageId: old.packageId,
        receivedAt: AT, feedbackId: "fb-" + shortHash(old.packageId), duplicateSamples: 0 });
    }
    store.close();
    const service = makeService(clients, { dataDir });
    t.after(() => service.close());
    assert.deepEqual(service.pullBundles({ installationId: clients[0]!.anonymousId }).bundles, []);
    const release = service.overview({ name: "test", role: "viewer" }).releases[0]!;
    assert.equal(release.stage, "paused");
    assert.match(release.pauseReason!, /微信入口/);
    const old = oldPackets[0]!;
    const dir = join(root, "queue");
    mkdirSync(join(dir, "pending"), { recursive: true });
    writeFileSync(join(dir, "pending", old.packageId + ".json"), JSON.stringify(old));
    const box = new CloudOutbox({ dir, now: () => NOW, publicKeys: { [clients[0]!.keyId]: clients[0]!.publicPem } });
    let uploads = 0;
    await box.uploadPending({ async upload() { uploads++; return { status: "duplicate", feedbackId: "fb-old" }; } });
    assert.equal(uploads, 0);
    assert.equal(box.status().quarantine, 1);
    assert.equal(ingest(service, old).body.status, "rejected");
    const { aggregate } = service.status();
    assert.equal(aggregate?.totals.success, 2);
    assert.equal(aggregate?.skills.length, 0);
    for (const client of clients) assert.equal(ingest(service, packet(client)).body.status, "accepted");
    assert.equal(service.status().aggregate?.skills[0]?.knowledgeVersion, "kv-2");
    assert.equal(service.status().aggregate?.skills[0]?.status, "candidate");
  });

  test("导航计数仅限选定应用及版本的样本档，客户端与服务端拒绝错桶和非法计数", (t) => {
    const client = newInstall();
    const service = makeService([client]);
    t.after(() => service.close());
    const input = searchSnapshot(client, ["entered", "entered", "unchanged"]);
    for (const patch of [
      { consent: { ...input.consent, mode: "aggregate" as const } },
      { scope: "global" as const },
      { app: { ...input.app, version: "9.50.0" } },
      { app: { ...input.app, packageName: "com.other" } },
    ]) {
      assert.equal(buildCloudPackageFromTelemetry({ ...input, ...patch }).stats.navigationCounts, undefined);
    }
    const original = buildCloudPackageFromTelemetry(input);
    const invalid: Array<(pkg: CloudEvolutionPackage) => void> = [
      (pkg) => {
        pkg.consent.mode = "aggregate";
        delete pkg.cases;
      },
      (pkg) => {
        pkg.app!.version = "9.50.0";
      },
      (pkg) => {
        pkg.stats.traffic!.direct--;
        pkg.stats.traffic!.reuse++;
      },
      (pkg) => {
        pkg.stats.navigationCounts!.push(pkg.stats.navigationCounts![0]!);
      },
      (pkg) => {
        pkg.cases![0]!.knowledgeVersion = "kv-2";
      },
      ...[
        { count: 0 },
        { count: 1 },
        { count: -1 },
        { count: 2.5 },
        { count: 3 },
        { source: "private" },
        { day: "2026-12-18" },
        { result: "missing_input" },
        { hidden: "private" },
      ].map((patch) => (pkg: CloudEvolutionPackage) => {
        Object.assign(pkg.stats.navigationCounts![0]!, patch);
      }),
    ];
    for (const change of invalid) {
      const packet = structuredClone(original);
      change(packet);
      const forged = resign(packet, client);
      assert.equal(
        validateCloudPackage(forged, { now: NOW, publicKeys: { [client.keyId]: client.publicPem } }).ok,
        false,
      );
      assert.equal(ingest(service, forged).body.status, "rejected");
    }
    assert.equal(ingest(service, original).body.status, "accepted");
  });

  test("入口计数超限保留任务汇总，单个来源不能在回放样本里选择性保留正例", () => {
    const rows = searchRuns(Array<SearchResult>(257).fill("entered"), "9.49.0").map(({ runId, events }, index) => {
      const start = events.find((e) => e.type === "RunStarted")!;
      start.payload.knowledge_version = "kv-" + index;
      return { events, summary: summarizeRun({ runId, events })! };
    });
    const { telemetry } = feedbackSnapshots(rows, APP, true, NOW)[0]!;
    assert.equal(telemetry.stats.runs, 257);
    assert.equal(telemetry.navigation, undefined);
    assert.deepEqual(telemetry.cases, []);
  });

  test("按安装等权关联同一版本入口反例，替代路径只作研究，环境和后续失败不扣分", t => {
    const a = newInstall(), b = newInstall(), c = newInstall(), d = newInstall();
    const service = makeService([a, b, c, d]);
    t.after(() => service.close());
    for (const pkg of [searchPackage(a, ["entered", "entered", "entered"]), searchPackage(b, ["entered"])]) {
      assert.equal(ingest(service, pkg).body.status, "accepted");
    }
    const bundle = service.bundleRecords()[0]!;
    const bad = searchPackage(c, ["unchanged", "recovered", "environment", "later_failure"]);
    const ctx = { now: NOW, publicKeys: { [c.keyId]: c.publicPem } };
    assert.ok(validateCloudPackage(bad, ctx).ok);
    assert.doesNotMatch(JSON.stringify(bad), /私人关键词|com.example.demo/);
    assert.equal(bad.cases!.filter(x => x.navigationFailure).length, 2);
    const invalid = structuredClone(bad);
    const recovery = invalid.cases!.find(x => x.navigationFailure?.recovery)!;
    Object.assign(recovery.navigationFailure!.recovery!.from, { anchors: ["私人关键词"] });
    const forged = resign(invalid, c);
    assert.equal(validateCloudPackage(forged, ctx).ok, false);
    assert.equal(ingest(service, forged).body.status, "rejected");
    assert.equal(ingest(service, bad).body.status, "accepted");
    assert.equal(ingest(service, searchPackage(d, ["unchanged"], "9.50.0")).body.status, "accepted");
    const view = service.overview({ name: "test", role: "viewer" });
    const issue = view.navigationIssues.find(i => i.version === "9.49.0")!;
    assert.deepEqual(issue.reasons, { unchanged: 1, missing_input: 1 });
    assert.deepEqual(issue.affected, [bundle.candidates[0]!.id]);
    assert.equal(issue.alternatives[0]?.installs, 1);
    assert.equal(view.navigationIssues.find(i => i.version === "9.50.0")?.affected.length, 0);
    const candidate = view.candidates.find(s => s.id === issue.affected[0])!;
    assert.equal(candidate.successRate, 2 / 3);
    assert.equal(candidate.success, 4);
    assert.equal(candidate.failed, 2);
    assert.equal(candidate.status, "observing");
    const op = { bundleId: bundle.bundleId, revision: 0, action: "approve" as const, evidence: "sample" };
    const decision = service.manage(op, { name: "review", role: "reviewer" });
    assert.equal(decision.status, 409);
    assert.match(decision.error!, /反例/);
  });
  test("两种应用和两个引擎主版本分别签发，不互相覆盖候选和研究提案", t => {
    const clients = [newInstall(), newInstall()];
    const service = makeService(clients);
    t.after(() => service.close());
    for (const app of [APP, "com.example.other"]) {
      for (const engineVersion of ["0.2.39", "1.0.0"]) {
        for (const [index, client] of clients.entries()) {
          const pkg = pkgFor(client, app + engineVersion + index, { app, engineVersion });
          assert.equal(ingest(service, pkg).body.status, "accepted");
        }
      }
    }
    assert.equal(service.status().bundles, 4);
    for (const app of [APP, "com.example.other"]) {
      for (const engineMajor of [0, 1]) {
        const appHash = appHashOf(app);
        const { bundles } = service.pullBundles({ appHash, engineMajor });
        assert.equal(bundles.length, 1);
        const b = bundles[0]!;
        assert.equal(b.manifest?.appHash, appHash);
        assert.equal(b.compatibility.engineMajor, engineMajor);
        assert.equal(b.candidates.length, 1);
        assert.equal(b.proposals?.length, 1);
        assert.deepEqual(b.manifest?.dependencies, [{ candidateId: b.candidates[0]!.id, fixtures: [0, 1] }]);
        assert.ok(checkBundleSafety(b).ok);
      }
    }
    assert.deepEqual(service.pullBundles({ appHash: appHashOf("other.app") }).bundles, []);
  });
  test("合法包接收；重复 packageId 返回 duplicate；样本 sampleId 去重；坏包按原因拒绝并审计", () => {
    const a = newInstall();
    const service = makeService([a]);
    const pkg = pkgFor(a, "a");
    const ok = ingest(service, pkg);
    assert.equal(ok.body.status, "accepted");
    if (ok.body.status === "accepted") assert.match(ok.body.feedbackId, /^fb-[0-9a-f]{16}$/);
    assert.equal(service.status().packages, 1);

    const dup = ingest(service, pkg);
    assert.equal(dup.body.status, "duplicate");
    if (dup.body.status === "duplicate" && ok.body.status === "accepted") assert.equal(dup.body.feedbackId, ok.body.feedbackId);
    assert.equal(service.status().packages, 1, "重复包不重复入库");

    // 同安装同运行、不同 createdAt：packageId 变了，sampleId 相同 → 只保留新包，样本去重
    const pkg2 = pkgFor(a, "a", { createdAt: "2026-12-17T02:00:01.000Z" });
    assert.notEqual(pkg2.packageId, pkg.packageId);
    assert.deepEqual(
      pkg2.cases?.map((c) => c.sampleId),
      pkg.cases?.map((c) => c.sampleId),
    );
    const r2 = ingest(service, pkg2);
    assert.equal(r2.body.status, "accepted");
    const audit = service.auditLog();
    assert.ok(audit.some((e) => e.kind === "ingest" && e.detail?.["duplicateSamples"] === (pkg.cases?.length ?? 0)));
    assert.equal(service.status().packages, 2);

    // 坏签名
    const badSig = structuredClone(pkgFor(a, "b"));
    badSig.integrity.signature!.value = Buffer.from("nope").toString("base64");
    const r3 = ingest(service, badSig);
    assert.equal(r3.body.status, "rejected");
    if (r3.body.status === "rejected") assert.equal(r3.body.code, "bad_signature");

    // 篡改（摘要不符）
    const tampered = structuredClone(pkgFor(a, "c"));
    tampered.stats.runs = 99;
    const r4 = ingest(service, tampered);
    assert.equal(r4.body.status, "rejected");
    if (r4.body.status === "rejected") assert.equal(r4.body.code, "bad_digest");

    // 未知字段
    const extra = { ...pkgFor(a, "d"), extra: true } as unknown as CloudEvolutionPackage;
    const r5 = ingest(service, extra);
    assert.equal(r5.body.status, "rejected");
    if (r5.body.status === "rejected") assert.equal(r5.body.code, "field_not_allowed");

    // PII 残留（重新签名，让拒绝原因只落在 PII 上）
    const pii = structuredClone(pkgFor(a, "e"));
    (pii.failureClusters[0] as unknown as { key: string }).key = "perception|13812345678";
    const r6 = ingest(service, resign(pii, a));
    assert.equal(r6.body.status, "rejected");
    if (r6.body.status === "rejected") assert.equal(r6.body.code, "pii_residual");

    // 请求头不一致
    const r7 = ingest(service, pkgFor(a, "f"), { "x-package-id": "pkg-ffffffffffffffffffff" });
    assert.equal(r7.body.status, "rejected");
    if (r7.body.status === "rejected") assert.equal(r7.body.code, "header_mismatch");

    // 协议版本
    const r8 = ingest(service, pkgFor(a, "g"), { "x-protocol-version": "9" });
    assert.equal(r8.body.status, "rejected");
    if (r8.body.status === "rejected") assert.equal(r8.body.code, "protocol_version");

    // 未配置的签名 key
    const other = newInstall();
    const r9 = ingest(service, pkgFor(other, "h"));
    assert.equal(r9.body.status, "rejected");
    if (r9.body.status === "rejected") assert.equal(r9.body.code, "unknown_key");

    // 拒绝都留审计
    const rejectedAudit = service.auditLog().filter((e) => e.kind === "reject");
    assert.ok(rejectedAudit.length >= 6);
    assert.ok(rejectedAudit.every((e) => typeof e.detail?.["code"] === "string"));
  });

  test("按安装每日限额：超过后返回 retryable，不丢弃待传语义", () => {
    const a = newInstall();
    const service = makeService([a], { dailyUploadLimit: 1 });
    assert.equal(ingest(service, pkgFor(a, "a1")).body.status, "accepted");
    const limited = ingest(service, pkgFor(a, "a2"));
    assert.equal(limited.body.status, "retryable");
    if (limited.body.status === "retryable") assert.ok((limited.body.retryAfterSeconds ?? 0) > 0);
    assert.equal(service.status().packages, 1);
    assert.ok(service.auditLog().some((e) => e.kind === "rate_limit"));
  });
});

describe("云端服务：跨客户端聚合、失败研究与签名下发", () => {
  test("单个安装不生成跨客户端结论；两个安装才提炼技能候选与失败提案；包可被客户端验签", () => {
    const a = newInstall();
    const b = newInstall();
    const service = makeService([a, b]);

    assert.equal(ingest(service, pkgFor(a, "a")).body.status, "accepted");
    const single = service.status();
    assert.equal(single.bundles, 0, "单个安装不发布反馈包");
    assert.equal(single.aggregate?.skills[0]?.status, "observing");
    assert.equal(single.aggregate?.clusters[0]?.status, "observing");
    assert.equal(single.aggregate?.clusters[0]?.installs.length, 1);

    assert.equal(ingest(service, pkgFor(b, "b")).body.status, "accepted");
    const both = service.status();
    assert.equal(both.bundles, 1, "两个匿名安装才生成反馈包");
    assert.equal(both.research, 1);
    assert.equal(service.researchItems()[0]?.regression?.module, "device/perception.ts");
    const cluster = both.aggregate!.clusters[0]!;
    assert.equal(cluster.status, "research");
    assert.equal(cluster.count, 6);
    assert.equal(cluster.installs.length, 2);
    const skill = both.aggregate!.skills[0]!;
    assert.equal(skill.status, "candidate");
    assert.equal(skill.installs.length, 2);
    assert.match(skill.id, /^cloud\.flow\.[0-9a-f]{12}$/);

    const bundle = service.bundleRecords()[0]!;
    assert.equal(bundle.keyId, CLOUD_KEY_ID);
    assert.equal(bundle.candidates.length, 1);
    assert.equal(bundle.candidates[0]!.kind, "skill");
    assert.equal(bundle.proposals?.length, 1);
    assert.equal(bundle.proposals![0]!.kind, "training_data", "perception 失败簇只建议训练数据");
    assert.equal(bundle.proposals![0]!.state, "pending");
    assert.ok(bundle.fixtures.length >= 1);

    // 客户端侧验签 + 安全检查通过
    const verified = verifyBuiltinBundle(bundle, {
      now: NOW,
      publicKeys: { [CLOUD_KEY_ID]: CLOUD_PUBLIC },
      clientVersion: "0.1.43",
      engineMajor: 0,
    });
    assert.deepEqual(verified, { ok: true });
    assert.deepEqual(checkBundleSafety(bundle), { ok: true });
    const payload = bundle.candidates[0]!.payload as { steps: Array<{ primitive: string }>; app: string | null };
    assert.equal(payload.app, null);
    assert.deepEqual(
      payload.steps.map((s) => s.primitive),
      ["act.tap", "act.back"],
    );
    assert.ok(!JSON.stringify(bundle).includes(APP), "反馈包不含原始 app 包名");
  });

  test("单客户端刷包按安装权重摊薄：每安装总权重为 1", () => {
    const a = newInstall();
    const b = newInstall();
    const service = makeService([a, b]);
    for (let i = 0; i < 3; i++) assert.equal(ingest(service, pkgFor(a, `a${i}`, { failures: 1 })).body.status, "accepted");
    assert.equal(ingest(service, pkgFor(b, "b0", { failures: 1 })).body.status, "accepted");
    const agg = service.status().aggregate!;
    const cluster = agg.clusters[0]!;
    assert.equal(cluster.installs.length, 2);
    assert.equal(service.status().packages, 4);
    assert.equal(cluster.count, 2, "同一安装的累计快照不能重复计数");
    assert.ok(Math.abs(cluster.weightedCount - 2) < 1e-9, `weightedCount=${cluster.weightedCount}`);
  });

  test("失败研究：环境类不生成提案；guard_leak 高优先级；拉取按版本/引擎/过期过滤；回执可审计", () => {
    const a = newInstall();
    const b = newInstall();
    const service = makeService([a, b], { bundleTtlDays: 1 });
    const envPkg = pkgFor(a, "env", { consent: "aggregate" });
    // 把失败簇改成 environment（聚合包不带案例，仍可验证研究分流）
    const env2 = structuredClone(envPkg);
    env2.failureClusters = env2.failureClusters.map((c) => ({ ...c, primary: "environment", key: `environment|${c.app ?? "?"}` }));
    // 改字段后需重签：用 buildCloudPackage 重新生成太绕，这里直接改 pkg 后用安装私钥重签
    const signedEnv = resign(env2, a);
    assert.equal(ingest(service, signedEnv).body.status, "accepted");

    const bEnv = pkgFor(b, "env");
    const bEnv2 = structuredClone(bEnv);
    bEnv2.failureClusters = bEnv2.failureClusters.map((c) => ({ ...c, primary: "environment", key: `environment|${c.app ?? "?"}` }));
    assert.equal(ingest(service, resign(bEnv2, b)).body.status, "accepted");
    const envResearch = service.researchItems();
    assert.equal(envResearch.length, 1);
    assert.equal(envResearch[0]!.proposedKind, null, "环境失败只做诊断，不生成能力改进提案");
    assert.equal(service.status().bundles, 0, "只有诊断统计时不发布反馈包");

    // guard_leak 高优先级
    const c = newInstall();
    const d = newInstall();
    const service2 = makeService([c, d], { bundleTtlDays: 1 });
    for (const [inst, prefix] of [
      [c, "c"],
      [d, "d"],
    ] as const) {
      const p = pkgFor(inst, prefix);
      const leak = structuredClone(p);
      leak.failureClusters = leak.failureClusters.map((x) => ({ ...x, primary: "guard_leak", key: `guard_leak|${x.app ?? "?"}` }));
      assert.equal(ingest(service2, resign(leak, inst)).body.status, "accepted");
    }
    const research = service2.researchItems();
    assert.equal(research[0]!.priority, "high");
    assert.equal(research[0]!.proposedKind, "training_data");
    const bundle = service2.bundleRecords()[0]!;
    assert.equal(bundle.proposals?.[0]?.state, "pending", "guard 相关只以待审提案出现");

    // 拉取兼容性
    assert.equal(service2.pullBundles({ clientVersion: "0.1.43", engineMajor: 0 }).bundles.length, 1);
    assert.equal(service2.pullBundles({ clientVersion: "0.1.30", engineMajor: 0 }).bundles.length, 0);
    assert.equal(service2.pullBundles({ clientVersion: "0.1.43", engineMajor: 1 }).bundles.length, 0);
    assert.equal(service2.pullBundles({ clientVersion: "0.1.43" }).bundles.length, 1);

    // 回执
    const bundleId = bundle.bundleId;
    assert.equal(service2.receipt("bnd-missing", { installationId: c.anonymousId, status: "installed" }).ok, false);
    assert.equal(service2.receipt(bundleId, { installationId: c.anonymousId, status: "installed" }).ok, true);
    assert.equal(service2.status().receipts, 1);
    assert.ok(service2.auditLog().some((e) => e.kind === "receipt" && e.bundleId === bundleId));

    // 过期后不再下发
    const later = makeService([c, d], { dataDir: service2.dataDir, now: () => NOW + 2 * 24 * 60 * 60 * 1000 });
    assert.equal(later.pullBundles({ clientVersion: "0.1.43", engineMajor: 0 }).bundles.length, 0);
  });

  test("规范 JSON 与摘要稳定；不同字段顺序不影响验签", () => {
    const a = newInstall();
    const pkg = pkgFor(a, "a");
    const digest = packageDigest(pkg);
    const reordered = Object.fromEntries(Object.entries(pkg).reverse()) as CloudEvolutionPackage;
    assert.equal(packageDigest(reordered), digest);
    assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  });

  test("撤销已提交的贡献会重算候选、撤回缺少证据的包并拒绝旧队列", () => {
    const a = newInstall(), b = newInstall();
    const service = makeService([a, b]);
    const old = pkgFor(a, "a");
    for (const pkg of [old, pkgFor(b, "b")]) assert.equal(ingest(service, pkg).body.status, "accepted");
    const bundle = service.bundleRecords()[0]!;
    assert.equal(service.eraseFeedback(a.keyId, b.anonymousId, NOW).ok, false);
    const result = service.eraseFeedback(a.keyId, a.anonymousId, NOW);
    assert.ok("packages" in result && result.packages === 1);
    assert.equal(service.status().installs, 1);
    assert.equal(service.status().aggregate?.skills[0]?.status, "observing");
    assert.deepEqual(service.withdrawals().ids, [bundle.bundleId]);
    assert.ok(service.receipt(bundle.bundleId, { installationId: a.anonymousId, status: "reverted" }).ok);
    assert.equal(service.status().receipts, 0);
    assert.equal(ingest(service, old).body.status, "rejected");
    assert.equal(service.eraseFeedback(a.keyId, a.anonymousId, NOW).duplicate, true);
    assert.equal(service.status().packages, 1);
    service.close();
  });

  test("任务来源合计与实际分母一致，新版不接受复用经验自荐，旧回放只计任务数", (t) => {
    const a = newInstall(),
      b = newInstall();
    const service = makeService([a, b]);
    t.after(() => service.close());
    const packet = pkgFor(a, "today", { failures: 0 });
    const traffic = { direct: 1, scheduled: 0, reuse: 0, fallback: 0, human: 0, uncertain: 0 };
    const ctx = { now: NOW, publicKeys: { [a.keyId]: a.publicPem } };
    for (const patch of [
      { direct: 0 },
      { direct: 0, reuse: 1 },
      { direct: 2 },
      { direct: -1, fallback: 2 },
      { note: "private" },
    ]) {
      packet.stats.traffic = { ...traffic, ...patch };
      const forged = resign(packet, a);
      assert.equal(validateCloudPackage(forged, ctx).ok, false);
      assert.equal(ingest(service, forged).body.status, "rejected");
    }
    packet.stats.traffic = traffic;
    assert.equal(ingest(service, resign(packet, a)).body.status, "accepted");
    const legacy = pkgFor(b, "old", { failures: 0 });
    legacy.cases![0]!.playbookFingerprint = "ref-" + "a".repeat(24);
    assert.equal(ingest(service, resign(legacy, b)).body.status, "accepted");
    const result = service.overview({ name: "test", role: "viewer" });
    assert.deepEqual(result.versions[0]?.traffic, { ...traffic, unknown: 1 });
    assert.equal(result.totals?.runs, 2);
    assert.equal(result.candidates[0]?.installs, 1);
    assert.equal(result.releases.length, 0);
  });

  test("客户端、应用与布局相同时，按知识基线隔离新旧入口证据和反例", (t) => {
    const a = newInstall(),
      b = newInstall(),
      c = newInstall();
    const service = makeService([a, b, c], { minCandidateRate: 0.95 });
    t.after(() => service.close());
    function submit(client: Install, version: string | null) {
      const packet = searchPackage(client, ["entered"]);
      packet.cases![0]!.knowledgeVersion = version;
      assert.equal(ingest(service, resign(packet, client)).body.status, "accepted");
    }
    submit(a, "kv-1");
    submit(b, null);
    submit(c, "kv-2");
    const buckets = service.status().aggregate!.skills;
    assert.equal(buckets.length, 3);
    assert.ok(buckets.every((row) => row.installs.length === 1 && row.status === "observing"));
    assert.equal(service.status().bundles, 0);
    assert.throws(() => makeService([], { minCandidateRate: 2 }), /候选成功率/);
  });

  test("按观测日筛选近十四天正反例，完整统计仍保留，端云同时拒绝越界日期", (t) => {
    const a = newInstall(),
      b = newInstall(),
      c = newInstall();
    const service = makeService([a, b, c]);
    t.after(() => service.close());
    const packet = searchPackage(a, ["entered"]);
    assert.equal(packet.cases![0]!.observedDay, "2026-12-17");
    for (const observedDay of ["2026-12-16", "2026-12-18", "2026-11-31", AT, "其他"]) {
      const bad = structuredClone(packet);
      bad.cases![0]!.observedDay = observedDay;
      const forged = resign(bad, a);
      assert.equal(validateCloudPackage(forged, { now: NOW, publicKeys: { [a.keyId]: a.publicPem } }).ok, false);
      assert.equal(ingest(service, forged).body.status, "rejected");
    }
    const negative = searchPackage(c, ["unchanged"]);
    negative.sampleWindow.from = "2026-12-03T00:00:00.000Z";
    negative.stats.window.from = negative.sampleWindow.from;
    negative.cases![0]!.observedDay = "2026-12-03";
    for (const pkg of [packet, searchPackage(b, ["entered"]), resign(negative, c)]) {
      assert.equal(ingest(service, pkg).body.status, "accepted");
    }
    const active = service.rebuild(NOW + 13 * 86400000).aggregate;
    assert.equal(active.skills[0]?.status, "candidate");
    assert.equal(active.navigationIssues.length, 0);
    const stale = service.rebuild(NOW + 14 * 86400000).aggregate;
    assert.equal(stale.skills.length, 0);
    assert.equal(stale.totals.runs, 3);
  });

  test("过期内容收到新证据才续发，独立审核、重启幂等，撤回后不再续发", (t) => {
    let now = NOW;
    const a = newInstall(),
      b = newInstall(),
      c = newInstall();
    const options = { now: () => now, bundleTtlDays: 1, members: [], rollout: { internal: [c.anonymousId] } };
    let service = makeService([a, b, c], options);
    t.after(() => service.close());
    const query = { installationId: c.anonymousId, engineMajor: 0, clientVersion: "0.1.43" };
    const review = { name: "test-review", role: "reviewer" as const };
    const publish = { name: "test-publish", role: "publisher" as const };
    function send(client: Install, prefix: string) {
      const createdAt = new Date(now).toISOString();
      const packet = pkgFor(client, prefix, { failures: 0, createdAt });
      for (const row of packet.cases!) {
        if (prefix === "legacy") delete row.observedDay;
        else if (prefix !== "late") row.observedDay = createdAt.slice(0, 10);
      }
      packet.sampleWindow.to = createdAt;
      packet.stats.window.to = createdAt;
      const result = ingest(service, resign(packet, client));
      assert.equal(result.body.status, "accepted", JSON.stringify(result.body));
    }
    function release(bundleId: string) {
      assert.equal(
        service.manage({ bundleId, action: "approve", revision: 0, evidence: "report-1" }, review).status,
        200,
      );
      assert.equal(service.manage({ bundleId, action: "publish", revision: 1 }, publish).status, 200);
      assert.equal(service.pullBundles(query).bundles[0]?.bundleId, bundleId);
    }
    send(a, "first");
    send(b, "first");
    const first = service.bundleRecords()[0]!;
    release(first.bundleId);
    now += 86_400_001;
    assert.equal(service.rebuild(now).bundleId, null);
    assert.deepEqual(service.pullBundles(query).bundles, []);
    send(a, "first");
    send(b, "first");
    assert.equal(service.status().bundles, 1, "同样的运行与新的上报时间");
    now++;
    for (const prefix of ["legacy", "late"]) {
      send(a, prefix);
      send(b, prefix);
      assert.equal(service.status().bundles, 1, "晚到的历史窗口与旧案例不能续发");
      now++;
    }
    send(a, "second");
    assert.equal(service.status().bundles, 1, "仅一个新来源");
    send(b, "second");
    assert.equal(service.status().bundles, 2);
    const second = service.bundleRecords()[1]!;
    assert.notEqual(first.bundleId, second.bundleId);
    assert.notEqual(first.candidates[0]!.rollbackId, second.candidates[0]!.rollbackId);
    assert.equal(first.candidates[0]!.id, second.candidates[0]!.id);
    assert.ok(
      verifyBuiltinBundle(second, {
        now,
        clientVersion: "0.1.43",
        engineMajor: 0,
        publicKeys: { [CLOUD_KEY_ID]: CLOUD_PUBLIC },
      }).ok,
    );
    const next = service.overview(review).releases[0]!;
    assert.equal(next.renews, first.bundleId);
    assert.equal(next.stage, "pending");
    assert.equal(next.expired, false);
    assert.equal(service.overview(review).releases[1]?.expired, true);
    assert.deepEqual(service.pullBundles(query).bundles, []);
    const dataDir = service.dataDir;
    service.close();
    service = makeService([a, b, c], { ...options, dataDir });
    assert.equal(service.rebuild(now).bundleId, second.bundleId);
    assert.equal(service.status().bundles, 2);
    release(second.bundleId);
    assert.equal(service.manage({ action: "withdraw", bundleId: second.bundleId, revision: 2 }, publish).status, 200);
    now += 86_400_001;
    send(a, "third");
    send(b, "third");
    assert.equal(service.status().bundles, 2);
    assert.deepEqual(service.pullBundles(query).bundles, []);
  });

  function publishNavigation(service: EvolutionCloudService) {
    const admin = { name: "publisher", role: "publisher" as const };
    const reviewer = { name: "reviewer", role: "reviewer" as const };
    const current = () => service.overview(admin).releases[0]!;
    const { bundleId, digest, candidates } = current();
    const report = {
      reportId: "eval-test-123",
      bundleId,
      digest,
      dataset: "set-0123456789abcdef",
      mode: "device" as const,
      checks: {
        oldLayout: true,
        ambiguous: true,
        inputFocus: true,
        commit: true,
        crossApp: true,
        duplicate: true,
        rollback: true,
      },
      pairs: [1, 2].map((i) => ({
        id: "pair-0123456789abcde" + i,
        environment: "env-0123456789abcdef",
        candidateId: candidates[0]!,
        baseline: { passed: true, decisions: 4, ms: 2100, costMicros: 50 },
        candidate: { passed: true, decisions: 3, ms: 1200, costMicros: 40 },
        hit: true,
      })),
    };
    assert.equal(service.manage({ bundleId, revision: 0, action: "evaluate", report }, reviewer).status, 200);
    assert.equal(
      service.manage({ bundleId, revision: 1, action: "approve", evidence: report.reportId }, reviewer).status,
      200,
    );
    assert.equal(service.manage({ bundleId, revision: 2, action: "publish" }, admin).status, 200);
    return { admin, current, bundleId };
  }

  async function incidentClient(t: TestContext, loseReceipt: boolean) {
    const sources = [newInstall(), newInstall()];
    const client = newInstall();
    client.keyId = "inst-" + client.anonymousId.slice(5);
    let now = NOW;
    const service = makeService([...sources, client], {
      now: () => now,
      retentionDays: 1,
      rollout: { internal: [client.anonymousId] },
    });
    const dir = mkdtempSync(join(tmpdir(), "incident-client-"));
    t.after(() => {
      service.close();
      rmSync(service.dataDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    });
    for (const source of sources) {
      const packet = buildCloudPackageFromTelemetry(searchSnapshot(source, ["entered"]));
      assert.equal(ingest(service, packet).body.status, "accepted");
    }
    const { bundleId, current } = publishNavigation(service);
    const { anonymousId, secret, keyId, privatePem } = client;
    mkdirSync(join(dir, "cloud"));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ app: APP }));
    writeFileSync(join(dir, "cloud/identity.json"), JSON.stringify({ anonymousId, secret, keyId, privateKeyPem: privatePem }));
    writeFileSync(join(dir, "cloud/keys.json"), JSON.stringify({ [CLOUD_KEY_ID]: CLOUD_PUBLIC }));
    const calls: string[] = [];
    let offline = loseReceipt;
    let dropReply = loseReceipt;
    const transport: CloudTransport = async ({ path, body }) => {
      if (path.includes("bundles?")) {
        calls.push("pull");
        const query = new URLSearchParams(path.split("?")[1]);
        const result = service.pullBundles({ ...Object.fromEntries(query), engineMajor: Number(query.get("engineMajor")) });
        return { ...result, withdrawals: service.withdrawals() };
      }
      if (path.endsWith("/ingest")) {
        calls.push("ingest");
        throw Error("普通上报不可用");
      }
      const receipt = JSON.parse(body);
      calls.push(receipt.status);
      if (offline) throw Error("回执未送达");
      const result = service.receipt(bundleId, receipt);
      if (receipt.status === "reverted" && dropReply) {
        dropReply = false;
        throw Error("服务已确认但响应丢失");
      }
      return result;
    };
    const version = "0.2.42";
    const tick = (elapsed: number) => {
      calls.length = 0;
      now += elapsed;
      return syncIdleFeedback(dir, version, { mode: "aggregate", sinceMs: NOW, port: 18787 }, transport, now);
    };
    const open = () => KnowledgeStore.open(join(dir, "knowledge"));
    const env = { version: "9.49.0", locale: "zh-CN" };
    const candidates = () => eligibleSkills(open(), dir, version, "candidate", now, env);
    assert.deepEqual((await tick(0)).warnings, loseReceipt ? ["receipt"] : []);
    assert.equal(candidates().length, 1);
    const id = candidates()[0]!.skill.id;
    const writer = new TrajectoryWriter({ root: join(dir, "trajectory"), now: () => NOW + 1000, fsync: false });
    let actionId = "";
    for (const event of searchRuns(["unchanged"], env.version)[0]!.events) {
      if (event.type === "ActionRequested") {
        event.payload.replay = { kind: "skill", id, version: bundleId, bundle_id: bundleId, step: 1, total: 1 };
        actionId = writer.append(event).event_id;
        continue;
      }
      if (event.causation_id === "first") event.causation_id = actionId;
      if (actionId && event.type === "ObservationTaken") event.payload.package = "other.app";
      writer.append(event);
    }
    open().suspendBuiltin(bundleId, NOW + 1000);
    assert.deepEqual(candidates(), []);
    return {
      tick, calls, service, current, bundleId, open, candidates,
      reconnect() { offline = false; },
    };
  }

  test("补发安装回执后优先报告跨应用事故，同轮撤回，重启补发撤回回执", async (t) => {
    const { tick, calls, service, current, bundleId, open, candidates, reconnect } = await incidentClient(t, true);
    assert.deepEqual((await tick(60_000)).warnings, ["receipt"]);
    assert.deepEqual(calls, ["installed", "pull"]);
    assert.deepEqual(await tick(60_000), { ran: false, reason: "not_due" });
    reconnect();
    const recovered = await tick(900_000);
    assert.deepEqual(calls, ["installed", "usage", "pull", "reverted", "ingest"]);
    assert.deepEqual(recovered.warnings, ["receipt"]);
    assert.equal(recovered.outbox?.pending, 1);
    assert.equal(current().stage, "withdrawn");
    assert.equal(current().metrics.incident, 1);
    assert.equal(open().listBuiltinCandidates({ bundleId, state: "rolled_back" }).length, 1);
    assert.deepEqual((await tick(300_000)).warnings, []);
    assert.deepEqual(calls, ["reverted", "ingest", "pull"]);
    assert.equal(current().metrics.reverted, 1);
    assert.equal(service.auditLog().filter(e => e.kind === "receipt" && e.detail?.status === "reverted").length, 1);
    assert.deepEqual(candidates(), []);
  });

  test("留存清理后重新领到原包，补齐安装凭据再报告事故，停用期间不可召回", async (t) => {
    const { tick, calls, service, current, candidates } = await incidentClient(t, false);
    const elapsed = 86_400_001;
    service.rebuild(NOW + elapsed);
    assert.equal(current().metrics.installed, 0);
    assert.deepEqual((await tick(elapsed)).warnings, ["receipt_expired"]);
    assert.deepEqual(calls, ["usage", "pull", "installed", "ingest"]);
    assert.deepEqual(candidates(), []);
    assert.equal(current().metrics.installed, 1);
    assert.equal(current().metrics.incident, 0);
    assert.deepEqual((await tick(300_000)).warnings, []);
    assert.deepEqual(calls, ["usage", "pull", "reverted", "ingest"]);
    assert.equal(current().stage, "withdrawn");
    assert.equal(current().metrics.incident, 1);
    assert.equal(current().metrics.reverted, 1);
  });

  test("已发布入口出现其他落点时按实际分母暂停，补证后允许恢复", (t) => {
    const a = newInstall(), b = newInstall(), c = newInstall();
    const service = makeService([a, b, c], { rollout: { internal: [c.anonymousId] } });
    t.after(() => service.close());
    for (const client of [a, b]) {
      assert.equal(ingest(service, buildCloudPackageFromTelemetry(searchSnapshot(client, ["entered"]))).body.status, "accepted");
    }
    const { admin, current, bundleId } = publishNavigation(service);
    const send = (version: string, outcome: SearchResult) => {
      const packet = buildCloudPackageFromTelemetry(searchSnapshot(c, [outcome], version));
      delete packet.cases;
      assert.equal(ingest(service, resign(packet, c)).body.status, "accepted");
    };
    send("9.50.0", "other_landing");
    assert.equal(current().stage, "internal");
    send("9.49.0", "other_landing");
    assert.equal(current().stage, "paused");
    const view = service.overview(admin);
    assert.equal(view.candidates[0]?.successRate, 2 / 3);
    assert.equal(view.candidates[0]?.otherLandings, 1);
    assert.equal(view.candidates[0]?.installs, 2);
    assert.equal(view.totals?.failure, 0);
    assert.deepEqual(service.pullBundles({ installationId: c.anonymousId }).bundles, []);
    const resume = () => service.manage({ action: "resume", revision: current().revision, bundleId }, admin);
    assert.equal(resume().status, 409);
    send("9.49.0", "entered");
    assert.equal(service.overview(admin).candidates[0]?.successRate, 1);
    assert.equal(resume().status, 200);
  });

  test("升级后重算旧快照，原目标样本全部移出窗口时仍能拦住错落点的分发", (t) => {
    const a = newInstall(), b = newInstall(), c = newInstall();
    const config = { bundleTtlDays: 21, rollout: { internal: [c.anonymousId] } };
    const service = makeService([a, b, c], config);
    const dataDir = service.dataDir;
    for (const client of [a, b]) {
      const packet = buildCloudPackageFromTelemetry(searchSnapshot(client, ["entered"]));
      assert.equal(ingest(service, packet).body.status, "accepted");
    }
    const { admin, bundleId } = publishNavigation(service);
    const { navigationPolicy, landingConflicts, ...legacy } = service.status().aggregate!;
    assert.equal(navigationPolicy.minCandidateRate, 0.8);
    assert.deepEqual(landingConflicts, {});
    service.close();
    const day = NOW + 14 * 86400000;
    const store = new CloudStore(dataDir);
    const run = searchRuns(["other_landing"], "9.49.0")[0]!;
    for (const event of run.events) event.ts = new Date(day).toISOString();
    const { telemetry } = feedbackSnapshots([{ events: run.events, summary: summarizeRun(run)! }], APP, true, day)[0]!;
    const packet = buildCloudPackageFromTelemetry({ ...searchSnapshot(c, ["entered"]), telemetry });
    delete packet.cases;
    store.appendPackage({ installationId: c.anonymousId, packageId: packet.packageId, receivedAt: new Date(day).toISOString(),
      feedbackId: "fb-snapshot", duplicateSamples: 0, pkg: resign(packet, c) });
    store.saveAggregate({ ...legacy, generatedAt: new Date(day).toISOString() });
    store.close();
    const updated = makeService([a, b, c], { ...config, dataDir, now: () => day });
    t.after(() => updated.close());
    assert.deepEqual(updated.pullBundles({ installationId: c.anonymousId }).bundles, []);
    const view = updated.overview(admin);
    assert.equal(view.candidates.length, 0);
    const release = view.releases.find(r => r.bundleId === bundleId)!;
    assert.equal(release.stage, "paused");
    assert.equal(release.entries[0]?.otherLandings, 1);
    updated.rebuild(day);
    assert.equal(updated.overview(admin).releases[0]?.revision, release.revision);
  });

  test("最新快照中只剩未抽中的反例，仍能匹配正在发布的入口并暂停", (t) => {
    const a = newInstall(),
      b = newInstall(),
      c = newInstall();
    let now = NOW;
    const service = makeService([a, b, c], {
      now: () => now,
      bundleTtlDays: 21,
      rollout: { internal: [c.anonymousId] },
    });
    t.after(() => service.close());
    for (const client of [a, b]) {
      const packet = buildCloudPackageFromTelemetry(searchSnapshot(client, ["entered"]));
      assert.equal(ingest(service, packet).body.status, "accepted");
    }
    const { current, bundleId } = publishNavigation(service);
    now += 14 * 86400000;
    assert.equal(service.rebuild(now).aggregate.skills.length, 0);
    function submit(version: string) {
      const runs = searchRuns(
        ["environment", "environment", "environment", "environment", "environment", "unchanged"],
        version,
      );
      const rows = runs.map(({ runId, events }) => {
        for (const event of events) event.ts = new Date(now).toISOString();
        return { events, summary: summarizeRun({ runId, events })! };
      });
      const { telemetry } = feedbackSnapshots(rows, APP, true, now)[0]!;
      const packet = buildCloudPackageFromTelemetry({ ...searchSnapshot(a, ["unchanged"], version), telemetry });
      assert.equal(
        packet.cases!.some((row) => row.navigationFailure),
        false,
      );
      assert.equal(ingest(service, packet).body.status, "accepted");
    }
    submit("9.50.0");
    assert.equal(current().stage, "internal");
    submit("9.49.0");
    assert.equal(current().bundleId, bundleId);
    assert.equal(current().stage, "paused");
    assert.match(current().pauseReason!, /入口反例/);
    assert.equal(service.status().aggregate!.navigationIssues[0]?.count, 1);
  });

  test("灰度允许恰好达到通过率降幅和费用增幅上限，超过一微美元时立即暂停", (t) => {
    const a = newInstall(), b = newInstall(), updated = newInstall(), control = newInstall();
    let now = NOW;
    const service = makeService([a, b, updated, control], {
      now: () => now,
      rollout: {
        internal: [updated.anonymousId], internalControl: [control.anonymousId], requireBaseline: true,
        minInstalls: 1, observationMs: 0, minSuccessRate: 0.5, maxSuccessDrop: 0.06,
        baselineSuccessRate: 0.63, baselineCostMicros: 100, maxCostIncrease: 0.13,
      },
    });
    t.after(() => service.close());
    for (const client of [a, b]) {
      assert.equal(ingest(service, searchPackage(client, ["entered"])).body.status, "accepted");
    }
    const { current, bundleId } = publishNavigation(service);
    const report = (client: Install, costMicros: number) => {
      const installationId = client.anonymousId;
      const offer = service.pullBundles({ installationId, appHash: appHashOf(APP) }).opportunity!;
      const hit = client === updated ? 57 : 0;
      if (hit) assert.ok(service.receipt(bundleId, { installationId, status: "installed" }).ok);
      assert.ok(service.receipt(bundleId, {
        installationId, status: "effect", sinceMs: NOW, throughMs: ++now,
        effect: {
          revision: offer.revision, ...offer.profiles[0]!, eligible: 100, hit, independent: hit,
          verified: hit || 63, fallback: 0, human: 0, aborted: 0, environment: 0, decisions: 100,
          reviews: 100, screenshots: 200, steps: 100, tokens: 1000, costMicros, priced: 100, durationMs: 12000,
        },
      }).ok);
    };
    report(control, 10000);
    report(updated, 11300);
    assert.equal(current().stage, "internal");
    assert.equal(current().health.cohorts[0]?.reason, null);
    report(updated, 11301);
    assert.equal(current().stage, "paused");
    assert.match(current().pauseReason!, /费用/);
  });

  test("导航包按更新组全部适用任务放量，过往批次、使用回执和对照组不能抬高成功率", (t) => {
    const a = newInstall(),
      b = newInstall(),
      c = newInstall(),
      d = newInstall();
    let now = NOW;
    const service = makeService([a, b, c, d], {
      now: () => now,
      members: [],
      registration: true,
      rollout: {
        internal: [c.anonymousId],
        internalControl: [d.anonymousId],
        requireBaseline: true,
        minInstalls: 1,
        observationMs: 1000,
        baselineCostMicros: 50,
        stages: { 1: { observationMs: 1500 }, 10: { minSuccessRate: 0.99 }, 100: { minInstalls: 2, maxCostIncrease: 0.05 } },
      },
    });
    t.after(() => service.close());
    for (const client of [a, b])
      assert.equal(ingest(service, searchPackage(client, ["entered"])).body.status, "accepted");
    const { admin, current, bundleId } = publishNavigation(service);
    const advance = () => service.manage({ bundleId, action: "expand", revision: current().revision }, admin);
    function start(client: Install) {
      const installationId = client.anonymousId;
      const offer = service.pullBundles({ installationId, appHash: appHashOf(APP), engineMajor: 0 }).opportunity!;
      const sinceMs = now;
      const hit = offer.arm === "update" ? 1 : 0;
      if (hit) assert.ok(service.receipt(bundleId, { installationId, status: "installed" }).ok);
      return (eligible: number, priced = eligible, costMicros = 40 * priced) =>
        service.receipt(bundleId, {
          installationId,
          status: "effect",
          sinceMs,
          throughMs: now,
          effect: {
            revision: offer.revision,
            ...offer.profiles[0]!,
            eligible,
            hit,
            independent: hit,
            verified: eligible,
            fallback: 0,
            human: 0,
            aborted: 0,
            environment: 0,
            decisions: 3,
            reviews: 1,
            screenshots: 3,
            steps: 3,
            tokens: 10,
            costMicros,
            priced,
            durationMs: 1200,
          },
        });
    }
    const update = start(c),
      control = start(d);
    now += 1100;
    assert.ok(
      service.receipt(bundleId, {
        installationId: c.anonymousId,
        status: "usage",
        sinceMs: NOW,
        throughMs: now,
        counters: {
          success: 1,
          failed: 0,
          verified: 1,
          fallback: 0,
          incident: 0,
          costMicros: 40,
          priced: 1,
          decisions: 3,
          durationMs: 1200,
        },
      }).ok,
    );
    assert.ok(control(20).ok);
    assert.equal(advance().status, 409);
    assert.equal(current().health.metrics.runs, 0);
    assert.ok(update(4).ok);
    assert.equal(current().stage, "paused");
    assert.equal(current().health.rate, 0.25);
    assert.equal(current().health.metrics.verified, 4);
    assert.equal(service.manage({ bundleId, action: "resume", revision: 4 }, admin).status, 200);
    const next = start(c);
    const nextControl = start(d);
    now += 1100;
    assert.ok(update(5).ok);
    assert.equal(current().health.metrics.runs, 0);
    assert.ok(next(1, 0).ok);
    assert.equal(current().health.missingPrice, true);
    assert.equal(advance().status, 409);
    now++;
    assert.ok(next(1).ok);
    assert.ok(current().health.missingBaseline);
    assert.match(advance().error!, /同批次/);
    assert.ok(nextControl(1, 0).ok);
    assert.ok(current().health.missingPrice);
    assert.equal(advance().status, 409);
    now++;
    assert.ok(nextControl(1).ok);
    assert.equal(current().health.cohorts[0]?.control?.cost, 40);
    assert.equal(current().health.cohorts[0]?.update?.independent, 1);
    assert.equal(advance().release?.percent, 1);
    assert.equal(service.auditLog().at(-1)?.detail?.fromRevision, 5);
    assert.equal(current().health.rate, null);
    const live = start(c);
    now += 1100;
    assert.ok(live(1, 1, 60).ok);
    assert.equal(current().stage, "live");
    assert.equal(current().health.observed, false);
    now += 400;
    service.maintain();
    assert.match(current().pauseReason!, /平均费用/);
    assert.equal(service.manage({ bundleId, action: "resume", revision: current().revision }, admin).status, 200);
    const controlId = Array.from({ length: 256 }, (_, i) => "anon-" + i.toString(16).padStart(24, "0"))
      .find(id => parseInt(shortHash(bundleId + ":" + id, 8), 16) % 100 >= 50)!;
    const source = { ...newInstall(), anonymousId: controlId };
    assert.ok(service.register("inst-" + controlId.slice(5), controlId, source.publicPem));
    for (const percent of [10, 50, 100]) {
      const base = start(source), changed = start(c);
      now += current().health.observationMs;
      assert.ok(base(1).ok && changed(1).ok);
      assert.equal(advance().release?.percent, percent);
      assert.equal(current().health.floor, percent === 10 ? 0.99 : 0.95);
    }
    const full = start(c);
    const state = current();
    assert.equal(state.health.controlRevision, state.revision - 1);
    assert.equal(state.health.cohorts[0]?.control?.cost, 40);
    assert.equal(state.health.minInstalls, 2);
    assert.equal(state.health.controlMinInstalls, 1);
    const fullSecond = start(source);
    now += 1100;
    assert.ok(full(1, 1, 43).ok);
    assert.equal(current().stage, "live");
    assert.ok(fullSecond(1, 1, 43).ok);
    assert.equal(current().stage, "paused");
    assert.match(current().pauseReason!, /全量前对照/);
  });

  test("发布按阶段核对样本和成本，重复回执幂等，事故触发撤回", () => {
    const a = newInstall(), b = newInstall(), c = newInstall();
    let now = NOW;
    const service = makeService([a, b, c], { now: () => now, members: [], rollout: {
      internal: [c.anonymousId], minInstalls: 1, observationMs: 1000, baselineCostMicros: 50,
    } });
    for (const i of [a, b]) assert.equal(ingest(service, pkgFor(i, i.keyId)).body.status, "accepted");
    const bundleId = service.bundleRecords()[0]!.bundleId;
    const admin = { name: "发版", role: "publisher" as const };
    const review = { name: "评测", role: "reviewer" as const };
    const advance = (revision: number) => service.manage({ action: "expand", bundleId, revision }, admin);
    const query = { installationId: c.anonymousId, clientVersion: "0.1.43", engineMajor: 0 };
    assert.equal(service.pullBundles(query).bundles.length, 0);
    assert.equal(service.manage({ bundleId, action: "approve", revision: 0, evidence: "report-1" }, review).status, 200);
    assert.equal(service.manage({ bundleId, action: "publish", revision: 1 }, admin).status, 200);
    assert.equal(service.pullBundles(query).bundles.length, 1);
    assert.ok(service.receipt(bundleId, { status: "installed", installationId: c.anonymousId }).ok);
    const report = (costMicros: number, incident = 0, success = 1) => service.receipt(bundleId, {
      status: "usage", installationId: c.anonymousId, sinceMs: NOW, throughMs: now,
      counters: { costMicros, success, failed: 0, verified: success, incident, durationMs: 500 * success, decisions: success, fallback: 0, priced: success },
    });
    now += 1100;
    assert.ok(report(300).ok);
    assert.equal(advance(2).status, 409);
    assert.equal(service.overview(admin).releases[0]?.stage, "paused");
    assert.equal(service.pullBundles(query).bundles.length, 0);
    assert.equal(service.manage({ bundleId, action: "resume", revision: 3 }, admin).status, 200);
    now++;
    assert.equal(advance(4).status, 409);
    for (const [i, stage] of [1, 10, 50, 100].entries()) {
      now += 1100;
      assert.ok(report(300 + (i+1) * 40, 0, i+2).ok);
      const response = advance(4+i);
      assert.equal(response.release?.percent, stage);
      assert.ok(!JSON.stringify(response).includes(c.anonymousId));
      assert.equal(advance(5+i).status, 409);
    }
    now++;
    assert.ok(report(500, 1, 6).ok);
    assert.deepEqual(service.withdrawals().ids, [bundleId]);
    assert.equal(service.pullBundles(query).bundles.length, 0);
    assert.equal(service.overview(admin).releases[0]?.stage, "withdrawn");
    service.close();
  });

  test("阶段门槛写入审计，重启沿用本批，恢复分发按新配置重新观察", (t) => {
    const a = newInstall(),
      b = newInstall(),
      c = newInstall();
    const dataDir = mkdtempSync(join(tmpdir(), "loop-stages-"));
    let now = NOW;
    const open = (minInstalls: number) =>
      makeService([a, b, c], {
        dataDir,
        now: () => now,
        rollout: {
          internal: [c.anonymousId],
          observationMs: 86400000,
          baselineSuccessRate: 1,
          stages: { internal: { minInstalls, observationMs: 250, maxSuccessDrop: 0.02 } },
        },
      });
    let service = open(1);
    t.after(() => service.close());
    for (const client of [a, b])
      assert.equal(ingest(service, searchPackage(client, ["entered"])).body.status, "accepted");
    const { admin, bundleId } = publishNavigation(service);
    const audit = service.auditLog().at(-1)!.detail!;
    assert.equal(JSON.stringify(audit).includes(c.anonymousId), false);
    assert.equal((audit.thresholds as { minInstalls: number }).minInstalls, 1);
    service.close();
    service = open(3);
    const current = () => service.overview(admin).releases[0]!;
    const query = { installationId: c.anonymousId, appHash: appHashOf(APP), engineMajor: 0 };
    const offer = service.pullBundles(query).opportunity!;
    assert.equal(current().health.minInstalls, 1);
    assert.equal(current().health.floor, 0.98);
    assert.equal(current().health.observationEndsAt, NOW + 250);
    assert.ok(service.receipt(bundleId, { installationId: c.anonymousId, status: "installed" }).ok);
    assert.ok(
      service.receipt(bundleId, {
        installationId: c.anonymousId,
        status: "effect",
        sinceMs: now,
        throughMs: now,
        effect: {
          revision: offer.revision,
          ...offer.profiles[0]!,
          eligible: 2,
          hit: 1,
          independent: 1,
          verified: 2,
          fallback: 0,
          human: 0,
          aborted: 0,
          environment: 0,
          decisions: 6,
          reviews: 2,
          screenshots: 6,
          steps: 6,
          tokens: 20,
          costMicros: 80,
          priced: 2,
          durationMs: 2400,
        },
      }).ok,
    );
    now += 249;
    assert.equal(service.pullBundles(query).bundles.length, 1);
    now++;
    assert.equal(service.pullBundles(query).bundles.length, 0);
    assert.equal(current().stage, "paused");
    assert.equal(service.manage({ bundleId, action: "resume", revision: current().revision }, admin).status, 200);
    assert.equal(current().health.minInstalls, 3);
    assert.equal(current().health.observationEndsAt, now + 250);
    assert.equal(current().health.metrics.runs, 0);
  });

  test("拒绝未知灰度阶段、越界门槛和绕过同环境对照的配置", () => {
    for (const stages of [
      null,
      [],
      { 2: {} },
      { internal: null },
      { 1: { minInstalls: 0 } },
      { 10: { observationMs: -1 } },
      { 50: { minSuccessRate: 1.1 } },
      { 100: { maxCostIncrease: -0.2 } },
      { 10: { maxSuccessDrop: 2 } },
      { 10: { requireBaseline: false } },
      { 50: { typo: 4 } },
    ]) {
      assert.throws(() => makeService([], { rollout: { stages } as CloudServiceConfig["rollout"] }), /无效的灰度策略/);
    }
  });

  test("分组稳定、部分安装失败和失败率降级，观察期满后拉取前暂停", t => {
    const a = newInstall(), b = newInstall(), c = newInstall(), d = newInstall(), other = newInstall();
    let now = NOW;
    const service = makeService([a,b,c,d,other], { now: () => now, members: [], rollout: {
      internal:[c.anonymousId,d.anonymousId], minInstalls:1, observationMs:1000,
      minSuccessRate:0.6, baselineSuccessRate:0.95, maxSuccessDrop:0.05,
    } });
    t.after(()=>service.close());
    for (const i of [a,b]) assert.equal(ingest(service,pkgFor(i,i.keyId)).body.status,"accepted");
    const bundleId = service.bundleRecords()[0]!.bundleId;
    const admin = { name:"publisher", role:"publisher" as const };
    service.manage({bundleId,action:"approve",revision:0,evidence:"report-1"},{name:"reviewer",role:"reviewer"});
    service.manage({bundleId,action:"publish",revision:1},admin);
    const pull = (i:Install) => service.pullBundles({installationId:i.anonymousId,engineMajor:0}).bundles.length;
    assert.deepEqual([pull(c),pull(d),pull(other),pull(c)], [1,1,0,1]);
    assert.ok(service.receipt(bundleId,{installationId:d.anonymousId,status:"rejected",reason:"bad_signature"}).ok);
    assert.ok(service.receipt(bundleId,{installationId:c.anonymousId,status:"installed"}).ok);
    const usage = {installationId:c.anonymousId,status:"usage",sinceMs:NOW,throughMs:now,
      counters:{success:3,failed:1,verified:3,fallback:0,incident:0,costMicros:0,priced:0,decisions:4,durationMs:40}};
    assert.ok(service.receipt(bundleId,usage).ok);
    assert.equal(pull(c),1);
    now+=1001;
    assert.equal(pull(c),0);
    const row = service.overview(admin).releases[0]!;
    assert.equal(row.stage,"paused");
    assert.equal(row.health.rate,0.75);
    assert.match(row.pauseReason!,/独立成功率/);
    assert.equal(row.metrics.rejected,1);
    assert.equal(row.metrics.used,1);
    assert.equal(row.metrics.runs,4);
    assert.equal(service.manage({bundleId,action:"resume",revision:row.revision},admin).status,200);
    now+=1100;
    assert.ok(service.receipt(bundleId,{...usage,sinceMs:NOW+1002,throughMs:now,counters:{...usage.counters,success:1,failed:0,verified:1}}).ok);
    assert.equal(service.overview(admin).releases[0]?.health.metrics.runs,1);
    assert.equal(service.manage({bundleId,action:"expand",revision:row.revision+1},admin).release?.percent,1);
    const group = pull(other);
    assert.equal(pull(other),group);
    now+=31*86400_000;
    service.maintain();
    assert.equal(service.status().packages,0);
    assert.equal(service.status().receipts,0);
    assert.equal(service.status().aggregate?.totals.runs,0);
  });
});

test("跨应用待审变更限定动作、发行版本、独立来源，按原应用版本复查并随证据撤回", t => {
  const a = newInstall(), b = newInstall();
  const service = makeService([a, b], { researchMinCount: 4 });
  t.after(() => service.close());
  const changes = () => service.overview({ name: "team", role: "viewer" }).changes;
  let sequence = 0;
  function send(source: Install, app: string, engineVersion: string, failures: number, op = "act.tap", version = "2.0.0") {
    const createdAt = new Date(Date.parse(AT) + ++sequence).toISOString();
    const pkg = pkgFor(source, "batch-" + sequence, { app, engineVersion, failures, createdAt });
    pkg.app!.version = version;
    for (const c of pkg.failureClusters) c.rootOperation = op;
    const signed = resign(pkg, source);
    const result = ingest(service, signed);
    assert.equal(result.body.status, "accepted", JSON.stringify(result.body));
    assert.equal(ingest(service, signed).body.status, "duplicate");
  }
  const other = "com.example.second";
  send(a, APP, "0.2.9", 8);
  send(a, other, "0.2.9", 1);
  assert.deepEqual(changes(), [], "一个安装跨应用刷量");
  send(b, other, "0.2.9", 2, "act.input");
  assert.deepEqual(changes(), [], "不同动作");
  send(b, other, "0.2.9", 1);
  assert.deepEqual(changes(), [], "每个安装最多贡献两次门槛计数");
  send(b, other, "0.2.9", 2);
  const [change] = changes();
  assert.ok(change);
  assert.deepEqual([change.level, change.module, change.affected, change.apps, change.failures, change.runs],
    ["E4", "device/perception.ts", 2, 2, 11, 14]);
  assert.equal(change.cases.length, 2);
  assert.deepEqual(change.reviews, []);
  send(a, APP, "0.2.10", 0);
  send(b, other, "0.2.10", 0, "act.tap", "2.1.0");
  assert.equal(changes()[0]?.reviews[0]?.result, "缺少可比任务");
  send(b, other, "0.2.10", 0);
  send(b, other, "0.2.11", 1);
  const [updated] = changes();
  assert.ok(updated);
  assert.equal(updated.id, change.id);
  assert.deepEqual(updated.cases, change.cases);
  assert.deepEqual(updated.reviews.map(r => [r.engine, r.runs, r.failures, r.result]), [
    ["0.2.11", 2, 1, "仍有同类失败"], ["0.2.10", 2, 0, "暂未复现"],
  ]);
  assert.doesNotMatch(JSON.stringify(updated), /anon-|com\.example|ref-|batch-/);
  assert.ok(service.eraseFeedback(b.keyId, b.anonymousId, NOW).ok);
  assert.deepEqual(changes(), []);
});

test("签名安装身份、嵌套字段与版本隔离", () => {
  const a = newInstall(),
    b = newInstall();
  const service = makeService([a, b]);
  const pkg = pkgFor(a, "one");
  const wrong = structuredClone(pkg);
  wrong.installation.anonymousId = b.anonymousId;
  assert.equal(ingest(service, resign(wrong, a)).body.status, "rejected");
  const extra = structuredClone(pkg);
  Object.assign(extra.stats.model, { notes: "不能保存的文本" });
  assert.equal(ingest(service, resign(extra, a)).body.status, "rejected");
  assert.equal(service.status().installs, 0);
  assert.doesNotMatch(JSON.stringify(service.auditLog()), /不能保存/);
  assert.equal(ingest(service, pkg).body.status, "accepted");
  const shifted = pkgFor(b, "two");
  shifted.installation.engineVersion = "0.2.0";
  assert.equal(ingest(service, resign(shifted, b)).body.status, "accepted");
  assert.equal(service.status().bundles, 0);
  assert.equal(service.status().research, 0);
});

test("随机摘要中的连续数字不误报，普通字段中的手机号仍然拒收", () => {
  assert.equal(privacyScan({ runId: "ref-aaaa13812345678bbbbbbbbb" }).ok, true);
  assert.equal(privacyScan({ note: "13812345678" }).ok, false);
});
