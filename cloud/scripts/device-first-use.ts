/** Isolated offline test adapter for the Rust device acceptance test. No outbound network requests. */
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEngine } from "../../engine/scripts/host/engine.ts";
import { authorizedTelemetry } from "../../engine/src/evolution/cycle.ts";
import {
  buildCloudPackageFromTelemetry,
  ed25519Signer,
  newInstallation,
} from "../../engine/src/feedback/cloud-contract.ts";
import { installBuiltinBundle, type BuiltinBundle } from "../../engine/src/feedback/builtin-bundle.ts";
import { navigationSample } from "../../engine/src/feedback/navigation-sample.ts";
import { KnowledgeStore } from "../../engine/src/knowledge/store.ts";
import { EvolutionCloudService } from "../src/service.ts";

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
  const cloud = new EvolutionCloudService({
    dataDir: join(root, "cloud"),
    bundleKeyId: "lab",
    bundlePrivateKeyPem: signer.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    clientPublicKeys: Object.fromEntries(
      sources.map((i) => [i.name, i.keys.publicKey.export({ type: "spki", format: "pem" }).toString()]),
    ),
    clientInstallations: Object.fromEntries(sources.map((i) => [i.name, i.anonymousId])),
  });
  try {
    for (const i of sources) {
      const telemetry = authorizedTelemetry(join(root, i.name, "trajectory"), 1, Date.now(), true);
      if (!telemetry || telemetry.cases.length !== 1) throw Error("贡献轨迹不符合要求");
      const sample = navigationSample(telemetry.cases[0]!.events);
      if (!sample) {
        const trace = telemetry.cases[0]!.events;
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
      const pkg = buildCloudPackageFromTelemetry({
        telemetry,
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

function verify(root: string) {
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

if (process.argv[1] === import.meta.filename) {
  const [mode, root] = process.argv.slice(2);
  if (!root || !["prepare", "verify"].includes(mode ?? "")) throw Error("缺少试验阶段和目录");
  if (mode === "prepare") prepare(root);
  else verify(root);
}
