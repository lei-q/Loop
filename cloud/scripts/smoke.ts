import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSummaries } from "../../engine/src/evolution/analyzer.ts";
import { summarizeRun } from "../../engine/src/evolution/telemetry.ts";
import { buildTelemetryPackage } from "../../engine/src/feedback/telemetry.ts";
import { KnowledgeStore } from "../../engine/src/knowledge/store.ts";
import type { AnyTrajectoryEvent } from "../../engine/src/trajectory/events.ts";
import { TrajectoryWriter } from "../../engine/src/trajectory/writer.ts";
import { CloudStore } from "../src/store.ts";

// 独立的合成联调数据，不读取本机的运行轨迹、账号或设备内容。
const root = resolve(process.argv[3] ?? "tmp/evolution-smoke");
const cli = fileURLToPath(new URL("../../engine/scripts/cloud-exchange.ts", import.meta.url));
const origin = process.env.LOOP_SMOKE_ORIGIN ?? "http://127.0.0.1:18787";
function save(file: string, data: unknown) {
  writeFileSync(join(root, file), JSON.stringify(data), { mode: 0o600, flag: "wx" });
}
function run(client: string, ...args: string[]) {
  const text = execFileSync(process.execPath, [cli, "--installation", join(root, client, "identity.json"), ...args], {
    encoding: "utf8",
    timeout: 50000,
  });
  return JSON.parse(text);
}
function init() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const pair = generateKeyPairSync("ed25519");
  const clientPublicKeys: Record<string, string> = {};
  const clientInstallations: Record<string, string> = {};
  const at = new Date().toISOString();
  const version = JSON.parse(readFileSync(new URL("../../engine/package.json", import.meta.url), "utf8")).version;
  for (const name of ["seed", "phone"]) {
    const id = run(name, "--print-public-key");
    clientPublicKeys[id.keyId] = id.publicKeyPem;
    clientInstallations[id.keyId] = id.anonymousId;
    const runs = (["success", "fail", "fail"] as const).map((outcome, i) => {
      const runId = `synthetic-${name}-${i}`;
      const events: AnyTrajectoryEvent[] = [];
      function add(type: string, payload: unknown) {
        events.push({
          type,
          payload,
          ts: at,
          scope: { kind: "user" },
          run_id: runId,
          event_id: `${runId}-${events.length}`,
          seq: events.length + 1,
          schema_version: 1,
          source: "execution",
          device_id: null,
          causation_id: null,
          subgoal_id: null,
        } as AnyTrajectoryEvent);
      }
      add("RunStarted", { loop_version: version, mode: "learning", trigger: "user", origin: "chat", task_text: "合成任务，不得外发", playbook_id: null });
      add("ObservationTaken", { package: "com.example.demo", frame: null, tree: null });
      add("ActionRequested", { primitive: "act.tap", target: { text: "设置" }, args: {} });
      add("ActionExecuted", { ok: !i, screen_changed: !i });
      add("RunFinished", { outcome, verification: i ? "failed" : "passed", steps: 1, cost: 0, prelim_failure_tag: i ? "perception" : null });
      return { runId, events, outcome };
    });
    const analysis = analyzeSummaries(
      runs.map((r) => ({ ...summarizeRun(r)!, rootOperation: r.outcome === "fail" ? "act.tap" : null })),
      at,
    );
    save(`${name}/telemetry.json`, buildTelemetryPackage({ analysis, runs, createdAt: at }));
  }
  save("keys.json", { "smoke-release": pair.publicKey.export({ type: "spki", format: "pem" }) });
  save("config.json", {
    dataDir: join(root, "data"),
    clientPublicKeys,
    clientInstallations,
    bundleKeyId: "smoke-release",
    bundlePrivateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  console.log("已生成两份独立的合成安装和临时签发密钥");
}
function exchange() {
  const args = (name: string) => [
    "--cloud",
    origin,
    "--telemetry",
    join(root, name, "telemetry.json"),
    "--consent",
    "samples",
    "--bundle-keys",
    join(root, "keys.json"),
  ];
  const seed = run("seed", "--mode", "push", ...args("seed"));
  const store = new CloudStore(join(root, "data"));
  assert.equal(seed.push.receipts[0].status, "accepted");
  if (store.packages().length === 1) assert.equal(store.bundles().length, 0);
  const transport = process.argv[4];
  const phoneArgs = [...args("phone"), ...(transport ? ["--adb-transport", transport] : [])];
  const result = run("phone", ...phoneArgs);
  const report = result.pull[0];
  assert.equal(result.push.receipts[0].status, "accepted");
  assert.equal(result.push.outbox.pending, 0);
  assert.equal(report.installed.ok, true);
  assert.equal(report.receipt.ok, true);
  const local = KnowledgeStore.open(join(root, "phone", "knowledge"));
  const candidates = local.listBuiltinCandidates({ bundleId: report.bundleId, state: "candidate" });
  assert.equal(candidates.length, 1);
  assert.equal(local.pendingBuiltinProposals().length, 1);
  assert.equal(local.allPlaybooks().length, 0);
  const again = run("phone", ...phoneArgs);
  assert.equal(again.push.summary.uploaded, 0);
  assert.deepEqual(again.pull[0].installed.skipped, [candidates[0]!.id]);
  const packets = store.packages();
  assert.equal(packets.length, 2);
  assert.equal(store.bundles().length, 1);
  assert.equal(store.receipts().length, 1);
  assert.equal(store.receipts()[0]?.bundleId, report.bundleId);
  assert.equal(store.receipts()[0]?.installationId, packets[1]?.installationId);
  assert.equal(store.research().length, 1);
  assert.doesNotMatch(JSON.stringify([packets, store.bundles()]), /合成任务|com\.example\.demo|synthetic-phone|synthetic-seed/);
  console.log(
    JSON.stringify({
      transport: result.transport,
      feedbackId: result.push.receipts[0].feedbackId,
      bundleId: report.bundleId,
      candidate: candidates[0]!.id,
      state: candidates[0]!.state,
      receipts: store.receipts().length,
      packages: packets.length,
      research: store.research().length,
      retry: "幂等通过",
    }),
  );
}
// 宿主测试只使用上述合成数据，分区布局与桌面相同，模型不参与同步。
function prepareIdle() {
  const dir = join(root,"idle");
  mkdirSync(join(dir,"cloud"),{recursive:true,mode:0o700});
  copyFileSync(join(root,"phone","identity.json"),join(dir,"cloud","identity.json"));
  copyFileSync(join(root,"keys.json"),join(dir,"cloud","keys.json"));
  const telemetry = JSON.parse(readFileSync(join(root,"phone","telemetry.json"),"utf8"));
  const writer = new TrajectoryWriter({root:join(dir,"trajectory"),now: Date.now,fsync:false});
  for(const c of telemetry.cases) for(const e of c.events) {
    const {type,scope,source,payload,run_id}=e;
    writer.append({type,scope,source,payload,run_id,device_id:null,causation_id:null,subgoal_id:null});
  }
  const result=run("seed","--cloud",origin,"--telemetry",join(root,"seed","telemetry.json"),"--consent","samples","--mode","push");
  assert.equal(result.push.receipts[0].status,"accepted");
}
if (process.argv[2] === "prepare-idle") prepareIdle();
else if (process.argv[2] === "init") init();
else if (process.argv[2] === "exchange") exchange();
else throw new Error("用法：smoke.ts init|exchange|prepare-idle <临时目录> [ADB 传输编号]");
