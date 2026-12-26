import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorizedRuns, feedbackSnapshots, bundleUsage, effectsFor } from "../evolution/cycle.ts";
import { effectKey, validEffect, validOpportunity, type SignedOpportunity } from "./effect.ts";
import { KnowledgeStore } from "../knowledge/store.ts";
import { installBuiltinBundle, type BuiltinBundle } from "./builtin-bundle.ts";
import { appHashOf, buildCloudPackageFromTelemetry, canonicalJson, CONSENT_POLICY_VERSION, ed25519Signer, type CloudIngestResponse } from "./cloud-contract.ts";
import { CloudOutbox } from "./cloud-outbox.ts";
import { deploymentIdentity, readInstallation, signCloudRequest } from "./cloud-request.ts";

export interface IdleSyncConfig {
  mode: "aggregate" | "samples" | "receive";
  sinceMs: number;
  port: number;
  origin?: string;
  releaseKeys?: Record<string, string>;
}
export type CloudTransport = (req: ReturnType<typeof signCloudRequest>) => Promise<unknown>;
interface Receipt {
  bundleId: string;
  status: "installed" | "rejected" | "reverted";
  reason?: string;
}
interface SyncState {
  nextPoll: number;
  nextReport: number;
  snapshotHashes?: Record<string, string>;
  pendingReceipt?: Receipt;
  acknowledged?: string;
  usageHash?: Record<string, string>;
  outstandingWithdrawals?: string[];
  windows?: Array<{ offer: SignedOpportunity; since: number; until?: number }>;
}
const POLL = 15 * 60_000;
const RETRY = 5 * 60_000;
const DAY = 86_400_000;

/** 独立于分析周期的空闲同步；私钥只读本机私有文件，不进入 RPC。 */
export async function syncIdleFeedback(
  dataDir: string,
  clientVersion: string,
  cfg: IdleSyncConfig,
  transport: CloudTransport,
  now = Date.now(),
) {
  if (!Number.isSafeInteger(cfg.sinceMs) || cfg.sinceMs <= 0 || cfg.sinceMs > now || !["aggregate", "samples", "receive"].includes(cfg.mode))
    throw new Error("同步授权无效");
  const root = join(dataDir, "cloud");
  const manifest = join(dataDir, "scope.json");
  const app: unknown = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).app : undefined;
  if (app !== undefined && (typeof app !== "string" || !app)) throw new Error("应用分区无效");
  const fileName = join(root, "identity.json");
  const identity = cfg.origin ? deploymentIdentity(dataDir, cfg.origin) : readInstallation(fileName);
  const publicKeys: Record<string, string> = cfg.releaseKeys ?? JSON.parse(readFileSync(join(root, "keys.json"), "utf8"));
  if (!Object.keys(publicKeys).length || Object.values(publicKeys).some((k) => createPublicKey(k).asymmetricKeyType !== "ed25519"))
    throw new Error("未配置反馈签发公钥");
  // 端口、授权时间、档位、身份或签发方改变后不续传之前的队列。
  const scope = createHash("sha256")
    .update(JSON.stringify([identity.anonymousId, cfg.origin ?? cfg.port, cfg.mode, cfg.sinceMs, publicKeys]))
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
  const signer = ed25519Signer(identity.keyId, identity.privateKeyPem);
  const box = new CloudOutbox({
    dir: join(dir, "outbox"), publicKeys: { [identity.keyId]: identity.publicKeyPem }, now: () => now,
    rotation: { anonymousId: identity.anonymousId, previousKeys: identity.previousKeys, signer },
  });
  const http = (path: string, body?: unknown) => transport(signCloudRequest(identity, path, body));
  if (cfg.origin) {
    // 公钥变更后即使登记遇到网络故障，也停止信任旧公钥。
    writeFileSync(join(root, "keys.json.tmp"), JSON.stringify(publicKeys), { mode: 0o600 });
    renameSync(join(root, "keys.json.tmp"), join(root, "keys.json"));
    const result = await http("/v1/evolution/installations", {
      installationId: identity.anonymousId, publicKey: identity.publicKeyPem,
    }) as { ok?: boolean };
    if (!result?.ok) throw new Error("未能登记匿名安装身份");
  }
  const warnings: string[] = [];
  function validOffer(offer: SignedOpportunity) {
    if (
      typeof app !== "string" ||
      offer.installationId !== identity.anonymousId ||
      !validOpportunity(offer, appHashOf(app))
    )
      return false;
    const { signature, ...body } = offer;
    const key = publicKeys[body.keyId];
    return !!key && verify(null, Buffer.from(canonicalJson(body)), key, Buffer.from(signature, "base64"));
  }
  const trajectory = join(dataDir, "trajectory");
  let runs: ReturnType<typeof authorizedRuns> = [];
  if (cfg.mode !== "receive") {
    try { runs = authorizedRuns(trajectory, cfg.sinceMs, now); }
    catch { warnings.push("trajectory"); }
  }
  if (cfg.mode !== "receive" && now >= state.nextReport) {
    try {
      const groups = feedbackSnapshots(runs, app, cfg.mode === "samples", now);
      const hashes = state.snapshotHashes ??= {};
      for (const { telemetry, loop, version } of groups) {
        const key = [loop, version].join("/");
        const pkg = buildCloudPackageFromTelemetry({
          telemetry,
          ...(app ? { scope: "app", app: { packageName: app, version } } : {}),
          installation: { anonymousId: identity.anonymousId, clientVersion: loop, engineVersion: loop, platform: process.platform },
          consent: { mode: cfg.mode, policyVersion: CONSENT_POLICY_VERSION },
          installationSecret: identity.secret,
          signer,
        });
        // 未变更的旧版本不能靠每日同步刷新留存期限。
        const content = [{ ...pkg.stats, generatedAt: undefined }, pkg.failureClusters, pkg.cases];
        const hash = createHash("sha256").update(canonicalJson(content)).digest("hex");
        if (hashes[key] === hash) continue;
        const result = box.enqueue(pkg);
        if (!result.ok) throw new Error(result.code);
        hashes[key] = hash;
        save();
      }
      state.nextReport = now + (groups.length ? DAY : POLL);
      save();
    } catch {
      warnings.push("enqueue");
    }
  }
  const uploads = cfg.mode === "receive" ? { uploaded: 0, duplicate: 0, retryable: 0, rejected: 0, skipped: 0 } : await box.uploadPending(
    {
      upload: async (pkg) => {
        if (
          pkg.consent.mode !== cfg.mode ||
          pkg.installation.anonymousId !== identity.anonymousId ||
          (app && pkg.app?.packageHash !== appHashOf(app)) ||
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
    const result = response as { ok?: boolean; error?: string };
    if (result?.ok !== true) {
      if (result?.error !== "not_in_cohort" && result?.error !== "unknown_bundle") throw new Error("回执失败");
      warnings.push("receipt_expired");
    }
    if (result.ok && r.status === "installed") state.acknowledged = r.bundleId;
    if (r.status === "reverted") state.outstandingWithdrawals = state.outstandingWithdrawals?.filter(id => id !== r.bundleId);
    delete state.pendingReceipt;
    save();
  }
  try {
    if (state.pendingReceipt) {
      try { await acknowledge(state.pendingReceipt); }
      catch { warnings.push("receipt"); }
    }
    const query = new URLSearchParams({ installationId: identity.anonymousId, clientVersion, engineMajor: clientVersion.split(".")[0]! });
    if (app) query.set("appHash", appHashOf(app));
    const { bundles, withdrawals, opportunity } = (await http(`/v1/evolution/bundles?${query}`)) as {
      bundles: BuiltinBundle[];
      opportunity?: SignedOpportunity;
      withdrawals?: { kind: string; keyId: string; ids: string[]; signature: string };
    };
    if (!Array.isArray(bundles) || bundles.length > 1) throw new Error("下发格式错误");
    if (withdrawals) {
      const { signature, ...body } = withdrawals;
      const key = publicKeys[body.keyId];
      if (!key || body.kind !== "withdrawals" || !Array.isArray(body.ids) || body.ids.some(id => !/^bnd-[a-f0-9]{16}$/.test(id)) ||
          !verify(null, Buffer.from(canonicalJson(body)), key, Buffer.from(signature, "base64"))) throw new Error("撤回单无效");
      const store = KnowledgeStore.open(join(dataDir, "knowledge"));
      const affected = [...store.listBuiltinCandidates().filter(c => c.state !== "rolled_back"), ...store.pendingBuiltinProposals()]
        .filter(c => body.ids.includes(c.bundleId));
      if (affected.length) {
        state.outstandingWithdrawals = [...new Set([...(state.outstandingWithdrawals ?? []), ...affected.map(c => c.bundleId)])];
        if (state.pendingReceipt && body.ids.includes(state.pendingReceipt.bundleId)) delete state.pendingReceipt;
        save();
        store.transaction(s => {
          for (const id of new Set(affected.map(c => c.rollbackId))) {
            if (!s.rollbackBuiltinBundle(id, now).ok) throw new Error("撤回未完成");
          }
        });
      }
      for (const bundleId of state.outstandingWithdrawals ?? []) {
        if (state.pendingReceipt) break;
        state.pendingReceipt = { bundleId, status: "reverted" };
        save();
        await acknowledge(state.pendingReceipt);
      }
      if (bundles[0] && body.ids.includes(bundles[0].bundleId)) throw new Error("下发包已撤回");
    }
    if (cfg.mode === "samples" && app) {
      const windows = (state.windows ??= []);
      const prior = windows.at(-1);
      if (
        opportunity &&
        (!validOffer(opportunity) ||
          opportunity.expires <= now ||
          (opportunity.arm === "update") !== (bundles[0]?.bundleId === opportunity.bundleId))
      )
        throw Error("灰度分组无效");
      if (prior?.offer.signature !== opportunity?.signature || (opportunity && prior?.until)) {
        if (prior && !prior.until) prior.until = now;
        if (opportunity) windows.push({ offer: opportunity, since: now });
        save();
      }
    }
    const bundle = bundles[0];
    if (bundle && !state.pendingReceipt && bundle.bundleId !== state.acknowledged) {
      if (!/^bnd-[a-f0-9]{16}$/.test(bundle.bundleId)) throw new Error("反馈包编号错误");
      const store = KnowledgeStore.open(join(dataDir, "knowledge"));
      const result = installBuiltinBundle(bundle, {
        ...(app ? { app } : {}),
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
  if (cfg.mode !== "receive") {
    try {
      const hashes = state.usageHash ??= {};
      const rows = bundleUsage(trajectory, cfg.sinceMs, now, runs);
      let sent = 0;
      for (const [id, counters] of [...rows].sort((a,b) => b[1].incident - a[1].incident)) {
        const hash = createHash("sha256").update(canonicalJson(counters)).digest("hex");
        if (hashes[id] === hash) continue;
        const result = await http(`/v1/evolution/bundles/${id}/receipt`, {
          installationId: identity.anonymousId, status: "usage", counters, sinceMs: cfg.sinceMs, throughMs: now,
        }) as { ok: boolean; error?: string };
        if (!result.ok && !["erased", "not_in_cohort", "unknown_bundle"].includes(result.error ?? "")) throw Error("进化效果回执失败");
        hashes[id] = hash;
        save();
        if (++sent >= 3) break;
      }
      if (cfg.mode === "samples" && app && state.windows) {
        let effectsSent = 0;
        for (const window of [...state.windows]) {
          const { offer, since, until } = window;
          if (since < cfg.sinceMs || !validOffer(offer)) throw Error("无效的效果窗口");
          const throughMs = Math.min(now, until ?? now, offer.expires);
          const effects = effectsFor(runs, app, { ...offer, expires: throughMs }, since);
          let complete = true;
          for (const effect of effects) {
            if (!validEffect(effect)) throw Error("效果统计无效");
            const key = offer.bundleId + "/" + effectKey(effect);
            const hash = createHash("sha256").update(canonicalJson(effect)).digest("hex");
            if (hashes[key] === hash) continue;
            if (effectsSent >= 3) {
              complete = false;
              break;
            }
            const result = (await http("/v1/evolution/bundles/" + offer.bundleId + "/receipt", {
              installationId: identity.anonymousId,
              status: "effect",
              effect,
              sinceMs: since,
              throughMs,
            })) as { ok: boolean; error?: string };
            if (!result.ok && !["erased", "not_in_cohort", "unknown_bundle"].includes(result.error ?? ""))
              throw Error("效果回执失败");
            hashes[key] = hash;
            effectsSent++;
            save();
          }
          if (complete && (until || now >= offer.expires)) state.windows = state.windows.filter((w) => w !== window);
        }
      }
    } catch { warnings.push("usage"); }
  }
  state.nextPoll = now + (warnings.length || outbox.pending ? RETRY : POLL);
  save();
  return { ran: true, uploads, outbox, installed, warnings };
}
