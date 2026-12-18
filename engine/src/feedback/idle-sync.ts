import { createHash, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorizedTelemetry } from "../evolution/cycle.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import { installBuiltinBundle, type BuiltinBundle } from "./builtin-bundle.ts";
import { buildCloudPackageFromTelemetry, CONSENT_POLICY_VERSION, ed25519Signer, type CloudIngestResponse } from "./cloud-contract.ts";
import { CloudOutbox } from "./cloud-outbox.ts";
import { readInstallation, signCloudRequest } from "./cloud-request.ts";

export interface IdleSyncConfig {
  mode: "aggregate" | "samples";
  sinceMs: number;
  port: number;
}
export type CloudTransport = (req: ReturnType<typeof signCloudRequest>) => Promise<unknown>;
interface Receipt {
  bundleId: string;
  status: "installed" | "rejected";
  reason?: string;
}
interface SyncState {
  nextPoll: number;
  nextReport: number;
  pendingReceipt?: Receipt;
  acknowledged?: string;
}
const POLL = 15 * 60_000;
const RETRY = 5 * 60_000;
const DAY = 86_400_000;

/** 独立于分析周期的空闲同步；私钥只读分区私有文件，不进入 RPC。 */
export async function syncIdleFeedback(
  dataDir: string,
  clientVersion: string,
  cfg: IdleSyncConfig,
  transport: CloudTransport,
  now = Date.now(),
) {
  if (!Number.isSafeInteger(cfg.sinceMs) || cfg.sinceMs <= 0 || cfg.sinceMs > now || !["aggregate", "samples"].includes(cfg.mode))
    throw new Error("同步授权无效");
  const root = join(dataDir, "cloud");
  const identity = readInstallation(join(root, "identity.json"));
  const publicKeys: Record<string, string> = JSON.parse(readFileSync(join(root, "keys.json"), "utf8"));
  if (!Object.keys(publicKeys).length || Object.values(publicKeys).some((k) => createPublicKey(k).asymmetricKeyType !== "ed25519"))
    throw new Error("未配置反馈签发公钥");
  // 端口、授权时间、档位、身份或签发方改变后不续传之前的队列。
  const scope = createHash("sha256")
    .update(JSON.stringify([identity.anonymousId, cfg.port, cfg.mode, cfg.sinceMs, publicKeys]))
    .digest("hex");
  const dir = join(root, scope);
  const file = join(dir, "state.json");
  const state: SyncState = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { nextPoll: 0, nextReport: 0 };
  if (state.nextPoll > now && state.nextPoll <= now + POLL) return { ran: false, reason: "not_due" };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  function save() {
    writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  }
  state.nextPoll = now + RETRY;
  save();
  const box = new CloudOutbox({ dir: join(dir, "outbox"), publicKeys: { [identity.keyId]: identity.publicKeyPem }, now: () => now });
  const http = (path: string, body?: unknown) => transport(signCloudRequest(identity, path, body));
  const warnings: string[] = [];
  if (now >= state.nextReport) {
    try {
      const telemetry = authorizedTelemetry(join(dataDir, "trajectory"), cfg.sinceMs, now, cfg.mode === "samples");
      if (telemetry) {
        const pkg = buildCloudPackageFromTelemetry({
          telemetry,
          installation: { anonymousId: identity.anonymousId, clientVersion, engineVersion: clientVersion, platform: process.platform },
          consent: { mode: cfg.mode, policyVersion: CONSENT_POLICY_VERSION },
          installationSecret: identity.secret,
          signer: ed25519Signer(identity.keyId, identity.privateKeyPem),
        });
        const result = box.enqueue(pkg);
        if (!result.ok) throw new Error(result.code);
      }
      state.nextReport = now + (telemetry ? DAY : POLL);
      save();
    } catch {
      warnings.push("enqueue");
    }
  }
  const uploads = await box.uploadPending(
    {
      upload: async (pkg) => {
        if (
          pkg.consent.mode !== cfg.mode ||
          pkg.installation.anonymousId !== identity.anonymousId ||
          Date.parse(pkg.sampleWindow.from) < cfg.sinceMs
        )
          return { status: "rejected", code: "scope", reason: "不在本次授权内" };
        return (await http("/v1/evolution/ingest", pkg)) as CloudIngestResponse;
      },
    },
    1,
  );
  let installed = 0;
  async function acknowledge(r: Receipt) {
    const response = await http(`/v1/evolution/bundles/${r.bundleId}/receipt`, {
      installationId: identity.anonymousId,
      status: r.status,
      ...(r.reason ? { reason: r.reason } : {}),
    });
    if ((response as { ok?: boolean })?.ok !== true) throw new Error("回执失败");
    if (r.status === "installed") state.acknowledged = r.bundleId;
    delete state.pendingReceipt;
    save();
  }
  try {
    if (state.pendingReceipt) await acknowledge(state.pendingReceipt);
    const query = new URLSearchParams({ installationId: identity.anonymousId, clientVersion, engineMajor: clientVersion.split(".")[0]! });
    const { bundles } = (await http(`/v1/evolution/bundles?${query}`)) as { bundles: BuiltinBundle[] };
    if (!Array.isArray(bundles) || bundles.length > 1) throw new Error("下发格式错误");
    const bundle = bundles[0];
    if (bundle && bundle.bundleId !== state.acknowledged) {
      if (!/^bnd-[a-f0-9]{16}$/.test(bundle.bundleId)) throw new Error("反馈包编号错误");
      const store = KnowledgeStore.open(join(dataDir, "knowledge"));
      const result = installBuiltinBundle(bundle, {
        store,
        now,
        clientVersion,
        engineMajor: Number(clientVersion.split(".")[0]),
        publicKeys,
      });
      if (result.ok) installed = result.installed.length;
      else warnings.push(result.code);
      state.pendingReceipt = {
        bundleId: bundle.bundleId,
        status: result.ok ? "installed" : "rejected",
        ...(!result.ok ? { reason: result.code } : {}),
      };
      save();
      await acknowledge(state.pendingReceipt);
    }
  } catch {
    warnings.push(state.pendingReceipt ? "receipt" : "pull");
  }
  const outbox = box.status();
  state.nextPoll = now + (warnings.length || outbox.pending ? RETRY : POLL);
  save();
  return { ran: true, uploads, outbox, installed, warnings };
}
