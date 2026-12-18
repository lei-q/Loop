/** 只驱动合成 App 的内存设备。用已安装且已验签的真实云端包走引擎 RPC，不伪造 run.finished。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { Engine } from "../../engine/scripts/host/engine.ts";
import { FakeBackend, HostFloor } from "../../engine/scripts/host/backend.ts";
import { Perception } from "../../engine/src/device/perception.ts";
import { RpcEndpoint } from "../../engine/src/shared/rpc.ts";
import { KnowledgeStore } from "../../engine/src/knowledge/store.ts";
import { eligibleSkills } from "../../engine/src/feedback/skill-trial.ts";
import { rollbackBuiltinBundle } from "../../engine/src/feedback/builtin-bundle.ts";

export async function trialSmoke(root: string, mode: "success" | "blocked" | "tampered" | "wrong_page" = "success") {
  const app = "com.example.demo";
  const dataDir = join(root, `trial-${mode}`);
  const dir = join(dataDir, "knowledge");
  const version = JSON.parse(readFileSync(new URL("../../engine/package.json", import.meta.url), "utf8")).version;
  assert.ok(!existsSync(dataDir));
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dataDir, "cloud"));
  copyFileSync(join(root, "keys.json"), join(dataDir, "cloud/keys.json"));
  copyFileSync(join(root, "phone/knowledge/builtin.json"), join(dir, "builtin.json"));
  writeFileSync(join(dataDir, "scope.json"), JSON.stringify({ app }));
  const input = new PassThrough(),
    output = new PassThrough();
  new Engine(new RpcEndpoint(input, output));
  const host = new RpcEndpoint(output, input, { timeoutMs: 5000 });
  const reference = new FakeBackend();
  const screen = async () => {
    const raw = await reference.observe("test");
    return {
      ...raw,
      package: app,
      treeXml: raw.treeXml!.replaceAll("com.demo.app", app),
      activity: raw.activity.replace("com.demo.app", app),
    };
  };
  const home = await screen();
  await reference.act("test", { kind: "tap" });
  const target = await screen();
  const screens = [home, target].map((x) => ({ package: app, activity: x.activity, treeXml: x.treeXml }));
  const device = new FakeBackend({
    screens: mode === "wrong_page" ? [screens[1]!] : screens,
    floor: new HostFloor(mode === "blocked" ? ["设置"] : []),
  });
  const store = KnowledgeStore.open(dir);
  const [c] = store.listBuiltinCandidates({ state: "candidate" });
  assert.ok(c);
  const nodes = screens.map((s, i) => ({
    id: `p${i}`,
    name: `页面${i}`,
    kind: null,
    isHome: i === 0,
    deepLink: null,
    lastVerifiedVersion: null,
    fingerprints: [new Perception().observe({ ...s, pkg: app, screen: null, png: null }).fingerprint!],
  }));
  const action = { primitive: "act.tap", args: {}, target: { text: "设置" } };
  store.admit(
    { app, nodes, playbooks: [{ id: "pb-local", app, template: "打开设置", steps: [{ from: "p0", to: "p1", action }] }] },
    { source: "exploration", runId: "seed", judged: "dual_judge" },
    Date.now(),
  );
  host.on("device.observe", () => device.observe("test"));
  host.on("device.act", (raw) => device.act("test", (raw as { action: { kind: string } }).action));
  const events: string[] = [];
  host.on("run.event", (raw) => {
    events.push((raw as { event: { type: string } }).event.type);
  });
  const done = new Promise<{ outcome: string }>((resolve) => host.on("run.finished", (r) => resolve(r as { outcome: string })));
  await host.request("engine.hello", {
    protocolVersion: "1",
    hostVersion: version,
    deviceIds: ["test"],
    primitiveManifest: ["act.tap"],
    safetyFloor: { commitWords: [], humanOnlyKinds: [], taintedPolicy: true },
    modelRoutes: {
      consent: { screenshots: false, uiTree: false, acknowledgedAt: "2026-12-18" },
      endpoints: { test: { baseUrl: "http://127.0.0.1:9", apiKey: "test" } },
      roles: { default: { endpoint: "test", model: "test" } },
    },
    dataDir,
  });
  const queue = async (skillTrials: boolean) =>
    (
      (await host.request("knowledge.revalidation_queue", { limit: 1, skillTrials })) as {
        jobs: Array<{ trialSkillId: string; playbookId: string; taskText: string }>;
      }
    ).jobs;
  assert.equal((await queue(false)).length, 0);
  const [job] = await queue(true);
  assert.equal(job?.trialSkillId, c.id);
  const start = {
    ...job,
    runId: "trial-1",
    deviceId: "test",
    scope: { kind: "account", account_id: "fixture" },
    origin: "revalidation",
    allow: [],
    budget: { maxSteps: 15 },
  };
  if (mode === "tampered") {
    const file = join(dir, "builtin.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.signed[c.bundleId].fixtures[0].events = [];
    writeFileSync(file, JSON.stringify(raw));
    await assert.rejects(host.request("run.start", start));
    assert.equal(device.actions.length, 0);
    return;
  }
  await host.request("run.start", start);
  const result = await done;
  assert.equal(events.includes("ModelCalled"), false);
  const after = KnowledgeStore.open(dir);
  assert.equal(after.playbook("pb-local")!.outcomes.length, 0);
  assert.equal((await queue(true)).length, 0);
  const record = after.listBuiltinCandidates()[0]!;
  if (mode !== "success") {
    assert.equal(record.state, "candidate");
    assert.equal(record.validation?.failures, 1);
    assert.equal(device.actions.length, 0);
    return;
  }
  assert.equal(result.outcome, "success");
  assert.equal(record.state, "promoted");
  assert.equal(device.actions.length, 1);
  assert.equal(eligibleSkills(after, dataDir, version, "promoted")[0]?.skill.id, c.id);
  assert.equal(eligibleSkills(after, dataDir, version, "promoted", Date.now() + 86400000 * 60).length, 0);
  assert.ok(rollbackBuiltinBundle(after, c.rollbackId, Date.now()).ok);
  assert.equal(eligibleSkills(KnowledgeStore.open(dir), dataDir, version, "promoted").length, 0);
  assert.equal(after.playbook("pb-local")?.invalid, false);
  return { bundle: c.bundleId, skill: c.id, actions: device.actions.length, modelCalls: 0, state: record.state, rollback: "ok" };
}
if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await trialSmoke(resolve(process.argv[2]!))));
