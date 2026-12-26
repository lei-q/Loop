import { ensureInstallation, manageInstallation } from "../src/feedback/cloud-request.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { installBuiltinBundle, type BuiltinBundle } from "../src/feedback/builtin-bundle.ts";
import { buildCloudPackageFromTelemetry, CONSENT_POLICY_VERSION, ed25519Signer } from "../src/feedback/cloud-contract.ts";
import { CloudOutbox } from "../src/feedback/cloud-outbox.ts";
import { KnowledgeStore } from "../src/knowledge/store.ts";
import { cloudHttp } from "./cloud-http.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
function required(name: string) {
  const v = arg(name);
  if (!v || v.startsWith("--")) throw new Error(`缺少 --${name}`);
  return v;
}
async function main() {
  if (process.argv.includes("--help")) {
    console.log(
      "联调：--installation <file> --print-public-key 或 --cloud http://127.0.0.1:<port> --mode push|pull|exchange [--telemetry <file|dir> --consent samples|aggregate] [--bundle-keys <file>] [--adb-transport <编号>]",
    );
    console.log("管理已注册身份：--phone-engine <分区根目录> --cloud <服务源地址> --mode rotate|revoke");
    return;
  }
  const mode = arg("mode") ?? "exchange";
  if (mode === "rotate" || mode === "revoke") {
    const dir = resolve(required("phone-engine"), ".management");
    const origin = required("cloud");
    await manageInstallation(dir, origin, mode, async r => {
      const response = await fetch(origin + r.path, {
        method: "POST", body: r.body, redirect: "error", signal: AbortSignal.timeout(12000),
        headers: { "Content-Type": "application/json", "X-Client-Key-Id": r.keyId,
          "X-Request-Time": r.at, "X-Request-Signature": r.signature },
      });
      if (response.status !== 200) return response.status;
      if ((await response.json()).ok !== true) throw Error("身份变更未确认");
      return response.status;
    });
    console.log(JSON.stringify({ mode, ok: true }));
    return;
  }
  if (process.argv.includes("--promote")) throw new Error("联调不能代替只读复验，仅允许安装候选");
  const file = resolve(required("installation"));
  const inst = ensureInstallation(file);
  const { anonymousId, publicKeyPem, keyId } = inst;
  if (process.argv.includes("--print-public-key")) return console.log(JSON.stringify({ anonymousId, publicKeyPem, keyId }));
  if (!["push", "pull", "exchange"].includes(mode)) throw new Error("模式不合法");
  const base = dirname(file);
  const transport = arg("adb-transport");
  const http = cloudHttp(required("cloud"), inst, transport);
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const clientVersion = arg("client-version") ?? version;
  const engineVersion = arg("engine-version") ?? version;
  const engineMajor = Number(engineVersion.split(".")[0]);
  const publicKeys = mode === "push" ? {} : JSON.parse(readFileSync(required("bundle-keys"), "utf8"));
  const result: Record<string, unknown> = { transport: transport ? "android-curl" : "host" };
  if (mode !== "pull") {
    const consent = required("consent");
    if (consent !== "aggregate" && consent !== "samples") throw new Error("必须明确选择上报档位");
    const input = resolve(required("telemetry"));
    const files = statSync(input).isDirectory()
      ? readdirSync(input)
          .filter((f) => /^pkg-[a-f0-9]+\.json$/.test(f))
          .sort()
          .map((f) => join(input, f))
      : [input];
    if (!files.length) throw new Error("没有上报包");
    const outbox = new CloudOutbox({
      dir: join(arg("outbox") ?? join(base, "cloud-outbox"), anonymousId, consent),
      publicKeys: { [keyId]: publicKeyPem },
    });
    const ids = files.map((f) => {
      const telemetry = JSON.parse(readFileSync(f, "utf8"));
      if (telemetry.schema !== 1 || telemetry.kind !== "evolution_cycle") throw new Error("不是周期上报包");
      const pkg = buildCloudPackageFromTelemetry({
        telemetry,
        installation: { anonymousId, clientVersion, engineVersion, platform: transport ? "android" : process.platform },
        consent: { mode: consent, policyVersion: CONSENT_POLICY_VERSION },
        installationSecret: inst.secret,
        signer: ed25519Signer(keyId, inst.privateKeyPem),
      });
      const queued = outbox.enqueue(pkg);
      if (!queued.ok) throw new Error(`入队失败：${queued.code}`);
      return pkg.packageId;
    });
    const summary = await outbox.uploadPending({ upload: (pkg) => http("/v1/evolution/ingest", pkg) });
    result.push = { summary, outbox: outbox.status(), receipts: ids.map((id) => outbox.sentReceipt(id)) };
    if (summary.retryable || summary.rejected || ids.some((id) => !outbox.sentReceipt(id))) process.exitCode = 1;
  }
  if (mode !== "push") {
    const query = new URLSearchParams({ installationId: anonymousId, clientVersion, engineMajor: String(engineMajor) });
    const { bundles } = (await http(`/v1/evolution/bundles?${query}`)) as { bundles: BuiltinBundle[] };
    const store = KnowledgeStore.open(arg("knowledge") ?? join(base, "knowledge"));
    const results = [];
    for (const bundle of bundles) {
      const installed = installBuiltinBundle(bundle, { store, now: Date.now(), clientVersion, engineMajor, publicKeys });
      if (!installed.ok) process.exitCode = 1;
      const receipt = await http(`/v1/evolution/bundles/${encodeURIComponent(bundle.bundleId)}/receipt`, {
        installationId: anonymousId,
        status: installed.ok ? "installed" : "rejected",
        ...(installed.ok ? {} : { reason: installed.code }),
      });
      if (receipt?.ok !== true) throw new Error("回执未确认");
      results.push({ bundleId: bundle.bundleId, installed, receipt });
    }
    result.pull = results;
  }
  console.log(JSON.stringify(result));
}
await main();
