/** Isolated offline test adapter for the Rust device acceptance test. No outbound network requests. */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEngine } from "../../engine/scripts/host/engine.ts";
import { readSummaries } from "../../engine/src/evolution/cycle.ts";
import { analyzeSummaries } from "../../engine/src/evolution/analyzer.ts";
import {
  buildCloudPackage,
  ed25519Signer,
  newInstallation,
} from "../../engine/src/feedback/cloud-contract.ts";
import { installBuiltinBundle, type BuiltinBundle } from "../../engine/src/feedback/builtin-bundle.ts";
import { navigationSample } from "../../engine/src/feedback/navigation-sample.ts";
import { KnowledgeStore } from "../../engine/src/knowledge/store.ts";
import { EvolutionCloudService, type CloudServiceConfig } from "../src/service.ts";
import { createCloudServer } from "../src/server.ts";
import { appHashOf, canonicalJson, sha256Hex, shortHash } from "../src/protocol.ts";
import type { Evaluation } from "../src/evaluation.ts";
import type { ReleaseAction } from "../src/release.ts";
import { navigationChecks } from "../src/navigation-checks.ts";
import { firstUsePlanner } from "../../engine/src/feedback/first-use.ts";
import { ensureInstallation } from "../../engine/src/feedback/cloud-request.ts";
import { syncIdleFeedback } from "../../engine/src/feedback/idle-sync.ts";
import { readBlob } from "../../engine/src/trajectory/writer.ts";
import { Perception } from "../../engine/src/device/perception.ts";
import type { TaskSpec } from "../../engine/src/execution/loop.ts";
import { once } from "node:events";
import assert from "node:assert/strict";

const app = "com.xingin.xhs";
const version = JSON.parse(readFileSync(new URL("../../engine/package.json", import.meta.url), "utf8")).version;
const tabs = ["综合", "视频", "用户", "笔记", "商品"];

// Local scripted decisions exercise normal engine RPC, Guard, Gateway and independent end-screen checks.
// The adapter sees only the model's text input. A failed precondition stops the task instead of guessing.
export function deviceEngine(word: string) {
  if (!["露营", "咖啡", "书桌"].includes(word)) throw Error("未知评测词");
  let opened = false,
    entered = false,
    submitted = false;
  function decide(body: string) {
    const r = JSON.parse(body);
    const content = r.messages.at(-1).content;
    const text = typeof content === "string" ? content : content.map((p: { text: string }) => p.text).join("\n");
    const lines = String(text).split("\n");
    const last = lines.find((l) => l.startsWith("结束时的文字："));
    if (last) {
      const labels = JSON.parse(last.slice("结束时的文字：".length)) as string[];
      const ok = labels.includes(word) && tabs.filter((t) => labels.includes(t)).length >= 2;
      return { verdict: ok ? "pass" : "fail", reason: ok ? "关键词和搜索结果分类均命中" : "终点证据不足" };
    }
    const foreground = lines.find((l) => l.startsWith("前台 app：")) ?? "";
    const input = lines.find((l) => l.startsWith("输入框："));
    const stop = { action: "fail", reason: "页面或输入状态不符合测试前提" };
    if (!foreground.startsWith("前台 app：" + app + "；")) return stop;
    if (foreground.endsWith(".IndexActivityV2") && !opened && !entered) {
      const targets = lines.filter((l) => /^\[\d+\] (文字|描述)「搜索」 .*可点 /.test(l));
      if (targets.length !== 1) return stop;
      opened = true;
      return { action: "tap", element: Number(targets[0]!.match(/^\[(\d+)\]/)![1]), reason: "唯一搜索入口" };
    }
    if (!foreground.endsWith(".GlobalSearchActivity")) return stop;
    if (!entered && input === "输入框：已获得焦点，内容「」") {
      entered = true;
      return { action: "input", text: word, reason: "已确认空白搜索框" };
    }
    if (entered && !submitted && input === "输入框：已获得焦点，内容「" + word + "」") {
      submitted = true;
      return { action: "enter", reason: "已核对关键词" };
    }
    if (submitted && tabs.filter((t) => text.includes("「" + t + "」")).length >= 2) {
      return { action: "done", reason: "已到搜索结果页" };
    }
    return submitted || opened ? { action: "wait", reason: "等待搜索页面稳定" } : stop;
  }
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname !== "127.0.0.1") throw Error("隔离测试仅支持本机");
    const content = JSON.stringify(decide(await req.text()));
    const chunk = {
      choices: [{ delta: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  createEngine(process.stdin, process.stdout);
}

function prepare(root: string) {
  const signer = generateKeyPairSync("ed25519");
  const publicKeys = { lab: signer.publicKey.export({ type: "spki", format: "pem" }).toString() };
  const sources = ["A", "B"].map((name) => ({ name, ...newInstallation(), keys: generateKeyPairSync("ed25519") }));
  const recipients = ["C3", "D3"].map((name) => {
    const dir = join(root, name);
    const identity = ensureInstallation(join(dir, "cloud/identity.json"));
    writeFileSync(join(dir, "cloud/keys.json"), JSON.stringify(publicKeys));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ app }));
    return identity;
  });
  const config: CloudServiceConfig = {
    rollout: { internal: [recipients[0]!.anonymousId], internalControl: [recipients[1]!.anonymousId] },
    dataDir: join(root, "cloud"),
    bundleKeyId: "lab",
    bundlePrivateKeyPem: signer.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    clientPublicKeys: Object.fromEntries(
      sources.map((i) => [i.name, i.keys.publicKey.export({ type: "spki", format: "pem" }).toString()]),
    ),
    clientInstallations: Object.fromEntries(sources.map((i) => [i.name, i.anonymousId])),
  };
  for (const recipient of recipients) {
    config.clientPublicKeys[recipient.keyId] = recipient.publicKeyPem;
    config.clientInstallations[recipient.keyId] = recipient.anonymousId;
  }
  writeFileSync(join(root, "lab.json"), JSON.stringify(config), { mode: 0o600, flag: "wx" });
  const cloud = new EvolutionCloudService(config);
  try {
    for (const i of sources) {
      // 只读试验只在本次进程内构造测试证据，正式用户反馈通道排除这类运行。
      const rows = readSummaries(join(root, i.name, "trajectory"));
      assert.equal(rows.length, 1);
      const { summary, events: trace } = rows[0]!;
      assert.equal(trace.find(e => e.type === "RunStarted")?.payload.read_only, true);
      const sample = navigationSample(trace);
      if (!sample) {
        const evidence = trace.slice(0, 16).map((e) => {
          if (e.type === "ObservationTaken") return { page: e.payload.fingerprint, features: e.payload.features };
          if (e.type === "RunStarted") return { env: e.payload.app_environment, origin: e.payload.origin };
          if (e.type === "ActionRequested")
            return {
              primitive: e.payload.primitive,
              label: (e.payload.target?.text ?? e.payload.target?.content_desc) === "搜索",
            };
          if (e.type === "GuardDecided") return { risk: e.payload.risk_tier, uncertain: e.payload.uncertain };
          return e.type;
        });
        console.log(JSON.stringify(evidence));
        throw Error("未能提炼已验证的搜索入口");
      }
      console.log(i.name, sample.from.skeleton, sample.to.skeleton, sample.version, sample.language);
      const createdAt = new Date().toISOString();
      const analysis = analyzeSummaries([summary], createdAt);
      const pkg = buildCloudPackage({
        createdAt,
        stats: analysis.snapshot,
        knowledgeVersion: trace.find(e => e.type === "RunStarted")?.payload.knowledge_version,
        failureClusters: analysis.failureClusters,
        cases: [{ runId: summary.runId, events: trace, outcome: "success" }],
        sampleWindow: { from: summary.at, to: summary.at, runCount: 1 },
        scope: "app",
        app: { packageName: app, version: sample.version },
        installationSecret: i.secret,
        signer: ed25519Signer(i.name, i.keys.privateKey),
        installation: {
          anonymousId: i.anonymousId,
          clientVersion: version,
          engineVersion: version,
          platform: process.platform,
        },
        consent: { mode: "samples", policyVersion: "2026-12-16" },
      });
      const rawBody = JSON.stringify(pkg);
      if (/露营|咖啡|书桌|<node|com\.xingin\.xhs/.test(rawBody)) throw Error("上报包中含原文");
      const receipt = cloud.ingest({ headers: {}, rawBody });
      if (receipt.body.status !== "accepted") throw Error("脱敏上报失败");
    }
    const bundle = cloud.bundleRecords().find((b) => b.candidates.some((c) => c.navigation));
    if (!bundle || bundle.fixtures.length !== 2) throw Error("两份独立经验未指向同一候选");
    assert.deepEqual(
      cloud.pullBundles({
        installationId: recipients[0]!.anonymousId,
        appHash: appHashOf(app),
        clientVersion: version,
        engineMajor: 0,
      }).bundles,
      [],
    );
    for (const name of ["C1", "C2"]) {
      const dir = join(root, name);
      mkdirSync(join(dir, "cloud"), { recursive: true });
      writeFileSync(join(dir, "cloud/keys.json"), JSON.stringify(publicKeys));
      writeFileSync(join(dir, "scope.json"), JSON.stringify({ app }));
      const store = KnowledgeStore.open(join(dir, "knowledge"));
      if (store.allPlaybooks().length || store.graph(app)) throw Error("分区非空");
      const installed = installBuiltinBundle(bundle as BuiltinBundle, {
        app,
        store,
        now: Date.now(),
        clientVersion: version,
        engineMajor: 0,
        publicKeys,
      });
      if (!installed.ok || installed.installed.length !== 1) throw Error("未能登记试验候选");
    }
  } finally {
    cloud.close();
  }
}

function verifyRollback(root: string) {
  for (const name of ["C1", "C2"]) {
    const dir = join(root, name, "knowledge");
    const store = KnowledgeStore.open(dir);
    const promoted = store.listBuiltinCandidates({ state: "promoted" })[0];
    if (!promoted?.navigationGraph?.edges.length) throw Error("本机未核实入口落点");
    const local = JSON.stringify(store.graph(app)?.toSnapshot());
    if (!store.rollbackBuiltinBundle(promoted.rollbackId, Date.now()).ok) throw Error("撤回失败");
    const reopened = KnowledgeStore.open(dir);
    if (
      reopened.listBuiltinCandidates({ state: "promoted" }).length ||
      JSON.stringify(reopened.graph(app)?.toSnapshot()) !== local
    )
      throw Error("撤回后本机知识不一致");
  }
}

function trial(root: string, name: string) {
  const dir = join(root, name);
  const trajectory = join(dir, "trajectory");
  const runs = readSummaries(trajectory);
  assert.equal(runs.length, 1);
  const { summary, events } = runs[0]!;
  const first = events.find((e) => e.type === "ObservationTaken");
  const start = events.find((e) => e.type === "RunStarted")?.payload;
  assert.ok(first?.payload.tree && first.payload.screen && start?.app_environment);
  const { screen, fingerprint, activity } = first.payload;
  assert.ok(first.payload.package === app && activity.endsWith(".IndexActivityV2"));
  const row = JSON.parse(readFileSync(join(dir, "device-result.json"), "utf8"));
  assert.ok(summary.outcome === "success" && summary.usage?.verification === "passed" && !summary.usage.uncertain);
  assert.equal(summary.usage.decisionCalls, row.decisions);
  const profile = { app: start.app_environment, screen, fingerprint, activity, loop: start.loop_version, budget: 8 };
  const environment = "env-" + shortHash(canonicalJson(profile), 16);
  const arm = { passed: true, decisions: row.decisions, ms: row.ms, costMicros: null };
  return { dir, start, trajectory, first, events, environment, hits: row.hits, arm };
}

function pair(root: string, index: number, bundle: BuiltinBundle) {
  const c = trial(root, "C" + index),
    d = trial(root, "D" + index);
  assert.equal(c.environment, d.environment, "两组初始页面与版本需要一致");
  assert.ok(c.start.task_text === d.start.task_text);
  assert.ok(c.hits === 1 && d.hits === 0);
  const candidate = bundle.candidates[0]!;
  const entry = c.events.find((e) => e.type === "ActionRequested")?.payload.replay;
  assert.ok(entry?.bundle_id === bundle.bundleId && entry.id === candidate.id);
  return {
    id: "pair-" + shortHash(c.environment + "/" + index, 16),
    environment: c.environment,
    candidateId: candidate.id,
    baseline: d.arm,
    candidate: c.arm,
    hit: true,
  };
}

async function deviceReport(root: string, bundle: BuiltinBundle): Promise<Evaluation> {
  const c = trial(root, "C1");
  const frame = c.first.payload;
  const blob = readBlob(c.trajectory, c.first.scope, frame.tree!);
  assert.ok(blob);
  const observation = new Perception().observe({
    pkg: app,
    activity: frame.activity,
    treeXml: new TextDecoder().decode(blob),
    screen: frame.screen!,
    png: null,
  });
  const task: TaskSpec = {
    targetApp: app,
    appEnvironment: c.start.app_environment,
    origin: "chat",
    trigger: "user",
    mode: "learning",
    taskText: c.start.task_text,
    subgoals: [],
    deviceId: "lab",
    runId: "guard-replay",
    scope: c.first.scope,
  };
  const store = KnowledgeStore.open(join(c.dir, "knowledge"));
  const planner = () =>
    firstUsePlanner(store, c.dir, version, task, {
      async next() {
        return { kind: "give_up", reason: "fallback" };
      },
    })!;
  const checks = await navigationChecks(planner, {
    task,
    observation,
    mode: "learning",
    attempt: 1,
    subgoal: { id: "task", description: "搜索", acceptanceRules: [], accept: () => false },
    lastDecision: null,
    pendingAction: null,
    feedback: null,
    lastExecution: null,
    recordModelCall: () => {},
  });
  assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
  const pairs = [pair(root, 1, bundle), pair(root, 2, bundle)];
  verifyRollback(root);
  const digest = sha256Hex(canonicalJson(bundle));
  return {
    reportId: "eval-device-" + digest.slice(0, 12),
    bundleId: bundle.bundleId,
    digest,
    mode: "device",
    dataset: "set-" + shortHash(canonicalJson(pairs.map((p) => p.id)), 16),
    pairs,
    checks: { ...checks, rollback: true },
  };
}

/** 每个阶段重启服务和安装端，使用临时成员和实际 HTTP 请求验签。 */
async function rollout(root: string, withdraw: boolean) {
  const config: CloudServiceConfig = JSON.parse(readFileSync(join(root, "lab.json"), "utf8"));
  const reviewer = randomBytes(32).toString("hex"),
    publisher = randomBytes(32).toString("hex");
  const { server, service } = createCloudServer({
    ...config,
    members: [
      { name: "lab-review", role: "reviewer", token: reviewer },
      { name: "lab-publish", role: "publisher", token: publisher },
    ],
  });
  const portFile = join(root, "lab-port");
  server.listen(withdraw ? Number(readFileSync(portFile, "utf8")) : 0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const port = address.port;
    if (!withdraw) writeFileSync(portFile, String(port));
    const origin = "http://127.0.0.1:" + port;
    const bundle = service.bundleRecords().find((b) => b.candidates.some((c) => c.navigation)) as BuiltinBundle;
    const { bundleId } = bundle;
    async function admin(token: string, action?: ReleaseAction) {
      const response = await fetch(origin + "/v1/evolution/admin/" + (action ? "release" : "overview"), {
        method: action ? "POST" : "GET",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: action ? JSON.stringify(action) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      const result = await response.json();
      assert.ok(response.ok, result.error);
      return result;
    }
    async function sync(name: string, now: number) {
      const result = await syncIdleFeedback(
        join(root, name),
        version,
        { mode: "receive", sinceMs: 1, port },
        async (request) => {
          assert.ok(request.path.startsWith("/v1/evolution/bundles"));
          const response = await fetch(origin + request.path, {
            method: request.body ? "POST" : "GET",
            body: request.body || undefined,
            headers: {
              "Content-Type": "application/json",
              "X-Client-Key-Id": request.keyId,
              "X-Request-Time": request.at,
              "X-Request-Signature": request.signature,
            },
            redirect: "error",
            signal: AbortSignal.timeout(5000),
          });
          assert.ok(response.ok);
          const message = await response.json();
          if (!withdraw && !request.body) assert.equal(message.opportunity.arm, name === "C3" ? "update" : "control");
          return message;
        },
        now,
      );
      assert.ok(result.ran);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.installed, !withdraw && name === "C3" ? 1 : 0);
    }
    const local = () => KnowledgeStore.open(join(root, "C3", "knowledge"));
    if (!withdraw) {
      const report = await deviceReport(root, bundle);
      await admin(reviewer, { action: "evaluate", bundleId, revision: 0, report });
      await admin(reviewer, { action: "approve", bundleId, revision: 1, evidence: report.reportId });
      await admin(publisher, { action: "publish", bundleId, revision: 2 });
      for (const name of ["C3", "D3"]) {
        const store = KnowledgeStore.open(join(root, name, "knowledge"));
        assert.ok(!store.graph(app) && !store.allPlaybooks().length && !store.listBuiltinCandidates().length);
        await sync(name, Date.now());
      }
      const released = (await admin(reviewer)).releases[0];
      assert.ok(
        released.stage === "internal" &&
          released.comparison.passed &&
          released.metrics.installed === 1 &&
          released.metrics.available === 2,
      );
      console.log("paired-device-report", JSON.stringify(report));
    } else {
      const followUp = pair(root, 3, bundle);
      const before = local();
      assert.ok(before.listBuiltinCandidates({ state: "promoted" })[0]?.navigationGraph?.edges.length);
      const independent = canonicalJson([before.graph(app)?.toSnapshot() ?? null, before.allPlaybooks()]);
      await admin(publisher, { action: "withdraw", bundleId, revision: 3 });
      await sync("C3", Date.now() + 16 * 60_000);
      const after = local();
      assert.equal(after.listBuiltinCandidates({ state: "rolled_back" }).length, 1);
      assert.equal(canonicalJson([after.graph(app)?.toSnapshot() ?? null, after.allPlaybooks()]), independent);
      const released = (await admin(reviewer)).releases[0];
      assert.ok(released.stage === "withdrawn" && released.metrics.reverted === 1 && released.metrics.used === 0);
      console.log(
        "controlled-first-use",
        JSON.stringify({ followUp, stage: released.stage, metrics: released.metrics }),
      );
    }
  } finally {
    server.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const [mode, root] = process.argv.slice(2);
  if (!root || !["prepare", "release", "verify"].includes(mode ?? "")) throw Error("缺少试验阶段和目录");
  if (mode === "prepare") prepare(root);
  else await rollout(root, mode === "verify");
}
