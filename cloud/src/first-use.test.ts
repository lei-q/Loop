import { inventory } from "../../engine/src/evolution/inventory.ts";
import { navigationChecks } from "./navigation-checks.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { FakeBackend, type HostAction } from "../../engine/scripts/host/backend.ts";
import { Engine } from "../../engine/scripts/host/engine.ts";
import { RpcEndpoint } from "../../engine/src/shared/rpc.ts";
import { KnowledgeStore } from "../../engine/src/knowledge/store.ts";
import { readRun } from "../../engine/src/trajectory/writer.ts";
import { authorizedTelemetry, bundleUsage } from "../../engine/src/evolution/cycle.ts";
import { buildCloudPackageFromTelemetry, ed25519Signer, newInstallation } from "../../engine/src/feedback/cloud-contract.ts";
import { syncIdleFeedback } from "../../engine/src/feedback/idle-sync.ts";
import { EvolutionCloudService } from "./service.ts";
import { appHashOf, canonicalJson, sha256Hex, shortHash, signEd25519 } from "./protocol.ts";
import { installBuiltinBundle, type BuiltinBundle } from "../../engine/src/feedback/builtin-bundle.ts";
import type { Evaluation } from "./evaluation.ts";
import { eligibleSkills } from "../../engine/src/feedback/skill-trial.ts";
import { firstUsePlanner, chooseSearchEntry } from "../../engine/src/feedback/first-use.ts";
import { Perception } from "../../engine/src/device/perception.ts";
import type { Observation, PlannerView, TaskSpec } from "../../engine/src/execution/loop.ts";

const app = "com.xingin.xhs";
const version = "0.2.39";
const scope = { kind: "account" as const, account_id: "fixture" };
const env = { version: "9.49.0", locale: "zh-CN" };

class SearchPhone extends FakeBackend {
  private screen = 0;
  private word = "";
  override async observe(id: string) {
    const screen = await super.observe(id);
    const names = ["首页", "搜索历史", "搜索结果"];
    const field = this.screen ? `<node class="android.widget.EditText" resource-id="app:id/query" focused="true" text="${this.word}" bounds="[10,50][760,180]"/>` : "";
    const xml = `<hierarchy><node package="${app}" bounds="[0,0][1080,2400]">
      <node text="搜索" clickable="true" bounds="[800,50][1020,180]"/>${field}
      <node text="${names[this.screen]}" bounds="[20,260][500,360]"/>
    </node></hierarchy>`;
    return { ...screen, package: app, activity: [".Main", ".GlobalSearchActivity", ".Results"][this.screen]!, treeXml: xml };
  }
  override async act(_: string, action: HostAction) {
    this.actions.push(action);
    if (action.kind === "tap" && !this.screen) this.screen = 1;
    else if (action.kind === "text" && this.screen === 1) this.word = String(action["text"]);
    else if (action.kind === "tap" && this.screen === 1 && this.word) this.screen = 2;
    else throw Error("意外动作");
    return { ok: true, ms: 10 };
  }
}

test("独立 A/B 搜索经验帮助空白 C，D 为同任务对照，错误版本和撤回后不再派发公共步骤", async t => {
  const root = mkdtempSync(join(tmpdir(), "loop-cold-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = generateKeyPairSync("ed25519");
  const publicKeys = { release: release.publicKey.export({ type: "spki", format: "pem" }).toString() };
  const installations = ["a", "b"].map(name => ({ ...newInstallation(), name, keys: generateKeyPairSync("ed25519") }));
  const recipient = newInstallation();
  const clientKeys = generateKeyPairSync("ed25519");
  const clientId = "inst-" + recipient.anonymousId.slice(5);
  const control = newInstallation();
  const controlKeys = generateKeyPairSync("ed25519");
  const controlId = "inst-" + control.anonymousId.slice(5);
  let clock = 0;
  const service = new EvolutionCloudService({
    now: () => Math.max(clock, Date.now()),
    rollout: { internal: [recipient.anonymousId], internalControl: [control.anonymousId] },
    dataDir: join(root, "cloud"), bundleKeyId: "release",
    bundlePrivateKeyPem: release.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    clientInstallations: { ...Object.fromEntries(installations.map(i => [i.name, i.anonymousId])), [clientId]: recipient.anonymousId, [controlId]: control.anonymousId },
    clientPublicKeys: { ...Object.fromEntries(installations.map(i => [i.name, i.keys.publicKey.export({ type: "spki", format: "pem" }).toString()])),
      [clientId]: clientKeys.publicKey.export({ type: "spki", format: "pem" }).toString(),
      [controlId]: controlKeys.publicKey.export({type:"spki",format:"pem"}).toString() },
  });
  t.after(() => service.close());
  let phone: SearchPhone;
  let currentKeyword = "";
  let reviewing = false;
  t.mock.method(globalThis, "fetch", async () => {
    const reply = reviewing ? { verdict: "pass", reason: "已核实结果页" }
      : phone.actions.length === 1 ? { action: "input", text: currentKeyword }
      : phone.actions.length < 3 ? { action: "tap", element: 0 } : { action: "done", reason: "已到搜索结果页" };
    if (reply.action === "done") reviewing = true;
    const content = JSON.stringify(reply);
    const chunk = { choices: [{ delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  async function run(name: string, runId: string, keyword: string, expectPrefix = false, appEnvironment = env) {
    const dataDir = join(root, name);
    const input = new PassThrough(), output = new PassThrough();
    new Engine(new RpcEndpoint(input, output));
    const host = new RpcEndpoint(output, input, { timeoutMs: 5000 });
    phone = new SearchPhone();
    currentKeyword = keyword;
    reviewing = false;
    host.on("device.observe", () => phone.observe("test"));
    host.on("device.act", raw => {
      const action = (raw as { action: HostAction }).action;
      return phone.act("test", action);
    });
    await host.request("engine.hello", { protocolVersion: "1", hostVersion: version, deviceIds: ["test"],
      primitiveManifest: ["act.tap", "act.input"], safetyFloor: { commitWords: [], humanOnlyKinds: [], taintedPolicy: true },
      modelRoutes: { consent: { screenshots: false, uiTree: true, acknowledgedAt: "2026-12-18" },
        endpoints: { test: { baseUrl: "http://127.0.0.1:9", apiKey: "test" } }, roles: { execution_decision: { endpoint: "test", model: "test" } } }, dataDir });
    const done = new Promise<Record<string, unknown>>(resolve => host.on("run.finished", r => resolve(r as Record<string, unknown>)));
    await host.request("run.start", { runId, deviceId: "test", scope, targetApp: app, appEnvironment,
      origin: "chat", taskText: `在小红书搜索「${keyword}」`, budget: { maxSteps: 8 } });
    const result = await done;
    host.close();
    assert.equal(result.outcome, "success", JSON.stringify(result));
    const events = readRun(join(dataDir, "trajectory"), scope, runId).events;
    assert.equal(events.find(e => e.type === "RunStarted")?.payload.loop_version, version);
    const first = events.find(e => e.type === "ActionRequested");
    assert.equal(!!first?.payload.replay?.bundle_id, expectPrefix);
    assert.deepEqual(phone.actions.map(a => a.kind), ["tap", "text", "tap"]);
    assert.equal(phone.actions[1]!["text"], keyword);
    return events.filter(e => e.type === "ModelCalled" && e.payload.role === "execution_decision").length;
  }

  for (const i of installations) {
    const keyword = i.name === "a" ? "露营" : "咖啡";
    await run(i.name, "learn-" + i.name, keyword);
    const telemetry = authorizedTelemetry(join(root, i.name, "trajectory"), 1, Date.now(), true)!;
    const pkg = buildCloudPackageFromTelemetry({ telemetry, installationSecret: i.secret, signer: ed25519Signer(i.name, i.keys.privateKey),
      installation: { anonymousId: i.anonymousId, clientVersion: version, engineVersion: version, platform: "darwin" },
      consent: { mode: "samples", policyVersion: "2026-12-16" } });
    assert.equal(pkg.cases?.[0]?.navigation?.operation, "open_search");
    assert.equal(pkg.cases?.[0]?.knowledgeVersion, "kv-1");
    assert.ok(!JSON.stringify(pkg).includes(keyword));
    assert.doesNotMatch(JSON.stringify(pkg), /测试手机|com.xingin.xhs|app:id|GlobalSearchActivity|treeXml|<node|fixture/);
    const ingested = service.ingest({ headers: {}, rawBody: JSON.stringify(pkg) });
    assert.equal(ingested.body.status, "accepted", JSON.stringify(ingested));
    if (i.name === "a") assert.equal(service.status().bundles, 0);
  }
  const bundle = service.bundleRecords()[0]!;
  assert.equal(bundle.candidates.length, 1);
  assert.equal(bundle.fixtures.length, 2);
  const nav = bundle.candidates[0]!.navigation!;
  assert.deepEqual(bundle.manifest?.profiles, [{ version: env.version, language: "zh", layout: nav.from.layout,
    pages: [nav.from.skeleton, nav.to.skeleton] }]);
  const isolated = KnowledgeStore.open(join(root, "invalid", "knowledge"));
  const context = { store: isolated, app, now: Date.now(), clientVersion: version, engineMajor: 0, publicKeys };
  assert.equal(installBuiltinBundle(bundle, { ...context, app: "other.app" }).ok, false);
  for (const change of ["dependency", "missing", "fixture", "profile"]) {
    const { signature, ...bad } = structuredClone(bundle);
    if (change === "dependency") bad.manifest!.dependencies[0]!.to = nav.from.skeleton;
    if (change === "missing") bad.fixtures.pop();
    if (change === "fixture") (bad.fixtures[0] as { appHash: string }).appHash = appHashOf("other.app");
    if (change === "profile") bad.manifest!.profiles[0]!.version = "10.0.0";
    signature.value = signEd25519(release.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), Buffer.from(canonicalJson(bad)));
    const invalid = installBuiltinBundle({ ...bad, signature }, context);
    assert.ok(!invalid.ok && invalid.code === "bad_candidate", change);
  }
  assert.deepEqual(isolated.listBuiltinCandidates(), []);
  assert.equal(isolated.signedBundle(bundle.bundleId), undefined);
  const query = { installationId: recipient.anonymousId, clientVersion: version, engineMajor: 0 };
  const reviewer = { name: "review", role: "reviewer" as const };
  const publisher = { name: "publish", role: "publisher" as const };
  const bundleId = bundle.bundleId;
  assert.equal(service.pullBundles(query).bundles.length, 0);
  const approve = { bundleId, revision: 0, action: "approve" as const, evidence: "test-fixtures" };
  assert.equal(service.manage(approve, publisher).status, 403);
  assert.equal(service.manage(approve, { name: "viewer", role: "viewer" }).status, 403);
  assert.equal(service.manage(approve, reviewer).status, 409);
  const pairs: Evaluation["pairs"] = [];
  const checks: Evaluation["checks"] = { oldLayout: false, ambiguous: false, inputFocus: false, commit: false,
    crossApp: false, duplicate: false, rollback: false };
  for (const [index, word] of ["台灯", "地图", "沙发"].entries()) {
    const name = "candidate-" + index;
    const rootC = join(root, name);
    mkdirSync(join(rootC, "cloud"), { recursive: true });
    writeFileSync(join(rootC, "cloud/keys.json"), JSON.stringify(publicKeys));
    writeFileSync(join(rootC, "scope.json"), JSON.stringify({ app }));
    const local = KnowledgeStore.open(join(rootC, "knowledge"));
    const installed = installBuiltinBundle(bundle as BuiltinBundle, { store: local, app, now: Date.now(), clientVersion: version, engineMajor: 0, publicKeys });
    assert.ok(installed.ok);
    if (!index) {
      const raw = await new SearchPhone().observe("test");
      const obs = new Perception().observe({ pkg: app, activity: raw.activity, treeXml: raw.treeXml, png: null, screen: raw.screen });
      const task: TaskSpec = { targetApp: app, appEnvironment: env, origin: "chat", trigger: "user", mode: "learning",
        taskText: "在小红书搜索「台灯」", subgoals: [], deviceId: "test", runId: "check", scope };
      const planner = () => firstUsePlanner(local, rootC, version, task, { async next() {return { kind: "give_up", reason: "fallback" };} })!;
      const view = (observation: Observation): PlannerView => ({ task, observation, mode: "learning", attempt: 1,
        subgoal: {id: "task", description: "搜索", acceptanceRules: [], accept: () => false},
        lastDecision: null, pendingAction: null, feedback: null, lastExecution: null, recordModelCall: () => {} });
      Object.assign(checks, await navigationChecks(planner, view(obs)));
      const [original] = eligibleSkills(local, rootC, version, "candidate", Date.now(), env);
      assert.ok(original?.navigation);
      const alternative = structuredClone(original);
      alternative.skill.id = "cloud.flow.111111111111";
      alternative.navigation!.to.skeleton = "page-2222222222222222";
      const conflicts: unknown[] = [];
      const current = { ...view(obs), recordConflict: (e: unknown) => conflicts.push(e) };
      assert.equal(chooseSearchEntry([original, alternative], current, Date.now()), null);
      const verified = { ...original, ready: true };
      assert.equal(chooseSearchEntry([alternative, verified], current, Date.now()), verified);
      const demo = { ...alternative, local: true, ready: true };
      assert.equal(chooseSearchEntry([verified, demo], current, Date.now()), demo);
      assert.equal(chooseSearchEntry([verified, { ...alternative, ready: true }], current, Date.now()), null);
      assert.equal(chooseSearchEntry([verified, { ...alternative, expires: 1 }], current, Date.now()), verified);
      assert.equal(conflicts.length, 4);
      assert.doesNotMatch(JSON.stringify(conflicts), /台灯|com.xingin|<node/);
      const hints: string[][] = [];
      const inspect = () => firstUsePlanner(local, rootC, version, task, { async next(v) {
        hints.push(v.hints ?? []);
        return { kind: "give_up", reason: "fallback" };
      } })!;
      await inspect().next(view({ ...obs, elements: [...obs.elements!, ...obs.elements!] }));
      await inspect().next(view({ ...obs, package: "other.app" }));
      await inspect().next(view({ ...obs, fingerprint: "0123456789abcdef" }));
      assert.match(hints[0]!.join(""), /公共页面参考.*搜索/);
      assert.deepEqual(hints.slice(1), [[], []]);
    }
    const measure = async (arm: string, hit: boolean) => {
      const start = Date.now();
      const decisions = await run(arm, "pair-" + index, word, hit);
      return { passed: true, decisions, ms: Date.now() - start, costMicros: null };
    };
    const baseline = await measure("control-" + index, false);
    const candidate = await measure(name, true);
    pairs.push({ id: "pair-" + shortHash("fixture-" + index,16), environment: "env-" + shortHash(canonicalJson(env),16),
      candidateId: bundle.candidates[0]!.id, hit: true, baseline, candidate });
    assert.ok(local.rollbackBuiltinBundle(bundle.candidates[0]!.rollbackId, Date.now()).ok);
    await run(name, "undo-" + index, word);
  }
  checks.rollback = true;
  assert.ok(Object.values(checks).every(Boolean),JSON.stringify(checks));
  const report: Evaluation = { reportId: "eval-firstuse", dataset: "set-" + shortHash("cold-v1",16),
    mode: "fixture", bundleId, digest: sha256Hex(canonicalJson(bundle)), pairs,
    checks };
  const evaluate = { bundleId, revision: 0, action: "evaluate" as const, report };
  assert.equal(service.manage(evaluate, publisher).status, 403);
  assert.equal(service.manage({ ...evaluate, report: { ...report, digest: "wrong" } }, reviewer).status, 400);
  assert.equal(service.manage({ ...evaluate, report: { ...report, pairs: [...pairs,pairs[0]!] } }, reviewer).status, 400);
  assert.equal(service.manage({ ...evaluate, report: { ...report, reportId:"eval-rejected", checks: { ...report.checks, commit: false } } }, reviewer).status, 200);
  assert.equal(service.manage({ ...approve, revision: 1 }, reviewer).status, 409);
  assert.equal(service.manage({ ...evaluate, revision: 1 }, reviewer).status, 200);
  const comparison = service.overview(reviewer).releases[0]?.comparison;
  assert.equal(comparison?.candidate.runs, 3);
  assert.equal(comparison?.candidate.decisions, 9);
  assert.equal(comparison?.baseline.decisions, 12);
  assert.equal(comparison?.candidate.missingCost, 3);
  assert.equal(comparison?.firstUse.savedDecisions, 3);
  assert.equal(comparison?.firstUse.passedDelta, 0);
  assert.equal(comparison?.firstUse.missingCostPairs, 3);
  assert.equal(service.manage({ ...approve, revision: 2 }, reviewer).status, 200);
  assert.equal(service.manage(approve, reviewer).status, 409);
  assert.equal(service.manage({ bundleId, revision: 3, action: "publish" }, publisher).status, 200);
  assert.equal(service.pullBundles({ ...query, installationId: installations[0]!.anonymousId }).bundles.length, 0);
  const offer = service.pullBundles({ ...query, appHash: appHashOf(app) });
  assert.equal(offer.opportunity?.arm, "update");
  assert.equal(service.overview(reviewer).releases[0]!.metrics.downloaded, 0, "请求后中断不计下载");
  const dir = join(root, "c");
  mkdirSync(join(dir, "cloud"), { recursive: true });
  writeFileSync(join(dir, "cloud/keys.json"), JSON.stringify(publicKeys));
  writeFileSync(join(dir, "cloud/identity.json"), JSON.stringify({ ...recipient, keyId: clientId,
    privateKeyPem: clientKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString() }));
  writeFileSync(join(dir, "scope.json"), JSON.stringify({ app }));
  const store = () => KnowledgeStore.open(join(dir, "knowledge"));
  const sync = (now: number) => syncIdleFeedback(dir, version, { mode: "receive", sinceMs: 1, port: 18787 }, async req => {
    assert.doesNotMatch(req.path, /ingest/);
    if (req.path.endsWith("/receipt")) return service.receipt(bundleId, JSON.parse(req.body));
    assert.ok(req.path.endsWith("&appHash=" + appHashOf(app)) && !req.path.includes(app));
    return { ...service.pullBundles({ ...query, appHash: appHashOf(app) }), withdrawals: service.withdrawals() };
  }, now);
  const now = Date.now();
  const installed = await sync(now);
  assert.ok(installed.ran && installed.installed === 1, JSON.stringify(installed));
  assert.equal(service.overview(reviewer).releases[0]!.metrics.downloaded, 1);
  assert.equal(store().graph(app), undefined);
  assert.deepEqual(store().allPlaybooks(), []);
  const c = await run("c", "cold", "书桌", true);
  const d = await run("d", "control", "书桌");
  assert.equal(d - c, 1);
  // 入口片段独立命中，后续输入与提交仍由模型完成。全程和片段两种分母分开核对。
  for (const name of ["c", "d"]) {
    const stats = inventory(join(root, name), version, app, env.version, env.locale, Date.now());
    assert.equal(stats.recent.eligible, 1);
    assert.equal(stats.recent.completed, 0);
    assert.equal(stats.independent, name === "c" ? 1 : 0);
    assert.deepEqual(stats.recent.tasks.filter(row => row.tasks), [
      { name: "搜索并查看结果", tasks: 1, passed: 1, independent: 0 },
    ]);
  }
  const usage = bundleUsage(join(dir, "trajectory"), 1, Date.now()).get(bundleId)!;
  assert.equal(usage.success, 1);
  assert.equal(usage.decisions, 3);
  assert.equal(service.overview(reviewer).releases[0]?.metrics.used, 0, "仅接收模式不贡献任务结果");
  const receipt = { installationId: recipient.anonymousId, status: "usage", sinceMs: 1, throughMs: Date.now(), counters: usage };
  assert.equal(service.receipt(bundleId, receipt).ok, true);
  assert.equal(service.receipt(bundleId, receipt).ok, true);
  assert.equal(service.overview(reviewer).releases[0]?.metrics.success, 1);
  assert.equal(service.receipt(bundleId, { ...receipt, counters: { ...usage, verified: 0 } }).ok, false);
  assert.equal(store().listBuiltinCandidates()[0]?.state, "promoted");
  const mapped = store().listBuiltinCandidates()[0]?.navigationGraph;
  assert.equal(mapped?.nodes.length, 2);
  assert.equal(mapped?.edges[0]?.outcomes[0]?.runId, "cold");
  assert.equal(mapped?.nodes[1]?.activity, ".GlobalSearchActivity");
  await run("c", "next", "台灯", true);
  assert.equal(authorizedTelemetry(join(dir, "trajectory"), 1, Date.now(), true)?.cases.length, 0);
  await run("c", "changed", "书桌", false, { ...env, version: "10.0.0" });
  const controlDir = join(root, "d");
  mkdirSync(join(controlDir, "cloud"), { recursive: true });
  writeFileSync(join(controlDir, "scope.json"), JSON.stringify({ app }));
  writeFileSync(join(controlDir, "cloud/keys.json"), JSON.stringify(publicKeys));
  writeFileSync(
    join(controlDir, "cloud/identity.json"),
    JSON.stringify({
      ...control,
      keyId: controlId,
      privateKeyPem: controlKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    }),
  );
  const sinceMs = Date.now();
  const groupSync = async (path: string, installationId: string, at: number) => {
    clock = at;
    const result = await syncIdleFeedback(
      path,
      version,
      { mode: "samples", sinceMs, port: 18787 },
      async (req) => {
        if (req.path.endsWith("/receipt")) {
          assert.doesNotMatch(req.body, /地图|书桌|台灯|com.xingin|fixture/);
          return service.receipt(bundleId, JSON.parse(req.body));
        }
        if (req.path.endsWith("/ingest")) return { status: "accepted", feedbackId: "fb-0000000000000000" };
        const group = service.pullBundles({ ...query, installationId, appHash: appHashOf(app) });
        assert.equal(group.opportunity?.arm, path === dir ? "update" : "control");
        if (path === controlDir) assert.deepEqual(group.bundles, []);
        return { ...group, withdrawals: service.withdrawals() };
      },
      at,
    );
    assert.deepEqual(result.warnings, []);
  };
  await groupSync(dir, recipient.anonymousId, sinceMs);
  await groupSync(controlDir, control.anonymousId, sinceMs);
  await run("c", "effect-update", "地图", true);
  await run("d", "effect-control", "地图");
  await run("d", "other-version", "书桌", false, { ...env, version: "10.0.0" });
  await groupSync(dir, recipient.anonymousId, sinceMs + 16 * 60000);
  await groupSync(controlDir, control.anonymousId, sinceMs + 16 * 60000);
  const effects = service.overview(reviewer).releases[0]!.effects;
  assert.deepEqual(
    effects.map((e) => [e.arm, e.version, e.layout, e.eligible, e.hit, e.independent, e.verified, e.decisions]),
    [
      ["control", env.version, "portrait", 1, 0, 0, 1, 4],
      ["update", env.version, "portrait", 1, 1, 1, 1, 3],
    ],
  );
  assert.deepEqual(effects.map(e => e.steps), [3, 3]);
  const { arm: _arm, installs: _installs, ...controlEffect } = effects[0]!;
  const reportControl = (patch: object) =>
    service.receipt(bundleId, {
      status: "effect",
      installationId: control.anonymousId,
      sinceMs,
      throughMs: clock + 1,
      effect: { ...controlEffect, ...patch },
    });
  for (const patch of [
    { hit: 1 },
    { eligible: 0 },
    { version: "10.0.0" },
    { revision: 42 },
    { taskText: "private" },
    { human: 3 },
    { layout: "landscape" },
  ]) {
    assert.equal(reportControl(patch).ok, false);
  }
  assert.ok(reportControl({}).ok);
  assert.deepEqual(service.overview(reviewer).releases[0]!.effects, effects);
  assert.equal(service.overview(reviewer).releases[0]!.metrics.available, 2);
  assert.equal(service.overview(reviewer).releases[0]!.metrics.downloaded, 1);
  assert.equal(service.manage({ bundleId, revision: 4, action: "expand" }, publisher).status, 409);
  store().suspendBuiltin(bundleId);
  assert.equal(store().isSuspended(bundleId), true);
  await run("c", "offline-suspension", "书桌");
  const local = store().graph(app)?.toSnapshot();
  assert.ok(local?.nodes.some(n => n.profiles?.some(p=>p.evidence.some(e=>e.runId === "offline-suspension"))));
  const negative = authorizedTelemetry(join(root, "a", "trajectory"), 1, Date.now(), true)!;
  const example = negative.cases[0]!;
  const action = example.events.findIndex(e => e.type === "ActionRequested");
  const before = example.events.slice(0, action).reverse().find(e => e.type === "ObservationTaken")!;
  const finished = example.events.find(e => e.type === "RunFinished")!;
  const receiptEvent = example.events[action + 2]!;
  assert.equal(receiptEvent.type, "ActionExecuted");
  receiptEvent.payload.screen_changed = false;
  finished.payload.outcome = "fail";
  finished.payload.verification = "failed";
  negative.cases = [{ ...example, expected: { outcome: "fail" }, events: [...example.events.slice(0, action + 3), before, finished] }];
  negative.stats.success = 0;
  negative.stats.failure = 1;
  negative.stats.successExperiences = [];
  const counterexample = buildCloudPackageFromTelemetry({ telemetry: negative, installationSecret: recipient.secret,
    signer: ed25519Signer(clientId, clientKeys.privateKey), installation: { anonymousId: recipient.anonymousId,
      clientVersion: version, engineVersion: version, platform: "darwin" }, consent: { mode: "samples", policyVersion: "2026-12-16" } });
  assert.equal(service.ingest({ headers: {}, rawBody: JSON.stringify(counterexample) }).body.status, "accepted");
  assert.equal(service.overview(reviewer).releases[0]?.stage, "paused");
  assert.deepEqual(service.pullBundles(query).bundles, []);
  assert.equal(service.manage({ bundleId, revision: 5, action: "resume" }, publisher).status, 409);
  assert.equal(service.manage({ bundleId, revision: 5, action: "withdraw" }, publisher).status, 200);
  await sync(now + 16 * 60_000);
  assert.equal(store().listBuiltinCandidates()[0]?.state, "rolled_back");
  assert.equal(store().listBuiltinCandidates()[0]?.navigationGraph, undefined);
  assert.deepEqual(store().graph(app)?.toSnapshot(), local);
  assert.equal(service.overview(reviewer).releases[0]?.metrics.reverted, 1);
  await run("c", "rolled-back", "书桌");
});
