import { aggregatePackages, researchFromClusters, type AggregateResult } from "./aggregate.ts";
import { buildBundleFromAggregate } from "./bundle.ts";
import {
  cmpVersion,
  PROTOCOL_VERSION,
  shortHash,
  type BuiltinBundle,
  type CloudEvolutionPackage,
  type CloudIngestResponse,
} from "./protocol.ts";
import { CloudStore, type AuditEntry, type InstallationRecord, type ResearchItem } from "./store.ts";
import { validatePackageServer } from "./validate.ts";

/**
 * 云端进化服务（P0 本地实现）：接收上报包 → 服务端二次校验/隐私门 → 幂等入库 →
 * 跨客户端聚合 → 失败研究 → 构建并签名反馈包 → 客户端拉取与回执。
 */

export interface CloudServiceConfig {
  dataDir: string;
  /** 客户端安装级上传公钥：keyId → PEM。 */
  clientPublicKeys: Record<string, string>;
  clientInstallations: Record<string, string>;
  bundleKeyId: string;
  bundlePrivateKeyPem: string;
  now?: () => number;
  maxPackageBytes?: number;
  dailyUploadLimit?: number;
  dailyByteLimit?: number;
  minInstalls?: number;
  researchMinCount?: number;
  bundleTtlDays?: number;
  proposalTtlDays?: number;
  minClientVersion?: string;
  maxClientVersion?: string;
  engineMajor?: number;
}

export interface IngestResult {
  httpStatus: number;
  body: CloudIngestResponse;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULTS = {
  maxPackageBytes: 256 * 1024,
  dailyUploadLimit: 20,
  dailyByteLimit: 2 * 1024 * 1024,
  minInstalls: 2,
  researchMinCount: 3,
  bundleTtlDays: 7,
  proposalTtlDays: 14,
  minClientVersion: "0.1.40",
};

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const direct = headers[name] ?? headers[name.toLowerCase()];
  return direct;
}

export class EvolutionCloudService {
  private readonly store: CloudStore;
  private readonly cfg: CloudServiceConfig;
  private readonly now: () => number;

  constructor(config: CloudServiceConfig) {
    this.cfg = config;
    this.store = new CloudStore(config.dataDir);
    this.now = config.now ?? (() => Date.now());
  }

  get dataDir(): string {
    return this.cfg.dataDir;
  }

  /** 接收一个客户端上报包；所有应用层结果都以 CloudIngestResponse 形式返回。 */
  ingest(input: { headers: Record<string, string | undefined>; rawBody: string }): IngestResult {
    const now = this.now();
    const at = new Date(now).toISOString();
    const rawBytes = Buffer.byteLength(input.rawBody, "utf8");
    if (rawBytes > (this.cfg.maxPackageBytes ?? DEFAULTS.maxPackageBytes)) {
      return this.rejected(null, "too_large", `请求体过大（${rawBytes} 字节）`, at);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.rawBody);
    } catch {
      return this.rejected(null, "bad_json", "请求体不是合法 JSON", at);
    }
    const pkgObj = parsed as Partial<CloudEvolutionPackage> | null;
    const packageId = typeof pkgObj?.packageId === "string" ? pkgObj.packageId : undefined;
    const installationId = typeof pkgObj?.installation?.anonymousId === "string" ? pkgObj.installation.anonymousId : undefined;

    // 请求头与包体一致性
    const proto = header(input.headers, "x-protocol-version");
    if (proto !== undefined && proto !== PROTOCOL_VERSION) {
      return this.rejected(installationId, "protocol_version", `不支持的协议版本：${proto}`, at, packageId);
    }
    const hPackage = header(input.headers, "x-package-id");
    if (hPackage !== undefined && hPackage !== pkgObj?.packageId)
      return this.rejected(installationId, "header_mismatch", "X-Package-Id 与包体不一致", at, packageId);
    const hKey = header(input.headers, "x-client-key-id");
    if (hKey !== undefined && hKey !== pkgObj?.integrity?.signature?.keyId)
      return this.rejected(installationId, "header_mismatch", "X-Client-Key-Id 与包体不一致", at, packageId);
    const hDigest = header(input.headers, "x-content-digest");
    if (hDigest !== undefined && hDigest !== pkgObj?.integrity?.digest)
      return this.rejected(installationId, "header_mismatch", "X-Content-Digest 与包体不一致", at, packageId);
    const hSig = header(input.headers, "x-signature");
    if (hSig !== undefined && hSig !== pkgObj?.integrity?.signature?.value)
      return this.rejected(installationId, "header_mismatch", "X-Signature 与包体不一致", at, packageId);

    const checked = validatePackageServer(parsed, {
      now,
      clientPublicKeys: this.cfg.clientPublicKeys,
      ...(this.cfg.maxPackageBytes !== undefined ? { maxBytes: this.cfg.maxPackageBytes } : {}),
    });
    if (!checked.ok) return this.rejected(installationId, checked.code, checked.reason, at, packageId);
    const pkg = checked.pkg;

    const key = pkg.integrity.signature!.keyId;
    if (this.cfg.clientInstallations[key] !== pkg.installation.anonymousId) {
      return this.rejected(null, "wrong_installation", "安装公钥不匹配", at);
    }
    // 幂等：同一 packageId 重试返回 duplicate，不重复计数
    const existing = this.store.packages().find((p) => p.packageId === pkg.packageId);
    if (existing) {
      if (existing.installationId !== pkg.installation.anonymousId || existing.pkg.integrity.digest !== pkg.integrity.digest) {
        return this.rejected(null, "id_conflict", "同一包标识对应不同内容", at);
      }
      this.store.audit({
        at,
        kind: "duplicate",
        installationId: pkg.installation.anonymousId,
        packageId: pkg.packageId,
        detail: { feedbackId: existing.feedbackId },
      });
      return { httpStatus: 200, body: { status: "duplicate", feedbackId: existing.feedbackId } };
    }

    // 速率限制（按安装/天）
    const day = dayKey(now);
    const rec = this.installationRecord(pkg.installation.anonymousId, day);
    const size = Buffer.byteLength(JSON.stringify(pkg), "utf8");
    if (
      rec.uploadsToday >= (this.cfg.dailyUploadLimit ?? DEFAULTS.dailyUploadLimit) ||
      rec.bytesToday + size > (this.cfg.dailyByteLimit ?? DEFAULTS.dailyByteLimit)
    ) {
      this.store.audit({ at, kind: "rate_limit", installationId: pkg.installation.anonymousId, packageId: pkg.packageId });
      return { httpStatus: 200, body: { status: "retryable", retryAfterSeconds: 3600, reason: "上传过于频繁，请稍后重试" } };
    }

    // 样本按 sampleId 幂等：同一 run 在不同包里只保留一次
    // 保存不可变签名原包；样本索引从已提交数据推导，避免索引先落盘后丢包。
    const prior = this.store.packages().filter((p) => p.installationId === pkg.installation.anonymousId);
    const seen = new Set(prior.flatMap((p) => p.pkg.cases?.map((c) => c.sampleId) ?? []));
    const duplicateSamples = pkg.cases?.filter((c) => seen.has(c.sampleId)).length ?? 0;
    const feedbackId = `fb-${shortHash(pkg.packageId, 16)}`;
    this.store.appendPackage({
      packageId: pkg.packageId,
      feedbackId,
      installationId: pkg.installation.anonymousId,
      receivedAt: at,
      pkg,
      duplicateSamples,
    });
    rec.uploadsToday += 1;
    rec.bytesToday += size;
    rec.totalUploads += 1;
    rec.accepted += 1;
    rec.lastSeenAt = at;
    this.store.saveInstallation(rec);
    this.store.audit({
      at,
      kind: "ingest",
      installationId: pkg.installation.anonymousId,
      packageId: pkg.packageId,
      detail: {
        feedbackId,
        mode: pkg.consent.mode,
        runs: pkg.stats.runs,
        cases: (pkg.cases?.length ?? 0) - duplicateSamples,
        duplicateSamples,
      },
    });

    try {
      this.rebuild(now);
    } catch (e) {
      this.store.audit({
        at,
        kind: "ingest",
        packageId: pkg.packageId,
        detail: { rebuildError: e instanceof Error ? e.message : String(e) },
      });
    }
    return { httpStatus: 200, body: { status: "accepted", feedbackId } };
  }

  private rejected(installationId: string | null | undefined, code: string, reason: string, at: string, packageId?: string): IngestResult {
    // 未验签的标识与任意文本不得落审计盘，也不应被计入安装数。
    this.store.audit({ at, kind: "reject", detail: { code } });
    return { httpStatus: 200, body: { status: "rejected", code, reason } };
  }

  private installationRecord(id: string, day: string): InstallationRecord {
    const existing = this.store.installation(id);
    if (!existing) {
      return { anonymousId: id, day, uploadsToday: 0, bytesToday: 0, totalUploads: 0, accepted: 0, rejected: 0, lastSeenAt: null };
    }
    if (existing.day !== day) {
      return { ...existing, day, uploadsToday: 0, bytesToday: 0 };
    }
    return existing;
  }

  /** 重新聚合、更新研究队列并发布签名反馈包；内容不变时 bundleId 稳定，不重复发布。 */
  rebuild(now: number): { aggregate: AggregateResult; research: ResearchItem[]; bundleId: string | null } {
    const at = new Date(now).toISOString();
    // 端侧周期包是累计快照，同安装/作用域/版本只累计最新一期。
    const snapshots = new Map<string, ReturnType<CloudStore["packages"]>[number]>();
    for (const p of this.store.packages()) {
      const { installation, app, consent } = p.pkg;
      const k = [p.installationId, installation.clientVersion, installation.engineVersion, app?.packageHash, app?.version].join("|");
      const previous = snapshots.get(k);
      if (!previous || previous.pkg.createdAt <= p.pkg.createdAt) snapshots.set(k, p);
    }
    const packages = [...snapshots.values()];
    const perInstall = new Map<string, number>();
    for (const p of packages) perInstall.set(p.installationId, (perInstall.get(p.installationId) ?? 0) + 1);
    const contributions = packages.map((p) => ({
      pkg: p.pkg,
      installationId: p.installationId,
      weight: 1 / Math.max(1, perInstall.get(p.installationId) ?? 1),
    }));
    const minInstalls = this.cfg.minInstalls ?? DEFAULTS.minInstalls;
    const researchMinCount = this.cfg.researchMinCount ?? DEFAULTS.researchMinCount;
    const aggregate = aggregatePackages(contributions, { generatedAt: at, minInstalls, researchMinCount });
    this.store.saveAggregate(aggregate);

    const research = researchFromClusters(aggregate.clusters, { now: at, minInstalls, researchMinCount });
    this.store.saveResearch(research);

    let engineMajor = this.cfg.engineMajor;
    if (engineMajor === undefined) {
      const last = packages[packages.length - 1];
      const m = last ? /^(\d+)\./.exec(last.pkg.installation.engineVersion) : null;
      engineMajor = m ? Number(m[1]) : 0;
    }
    const bundle = buildBundleFromAggregate(aggregate, research, {
      bundleKeyId: this.cfg.bundleKeyId,
      bundlePrivateKeyPem: this.cfg.bundlePrivateKeyPem,
      now,
      ttlDays: this.cfg.bundleTtlDays ?? DEFAULTS.bundleTtlDays,
      proposalTtlDays: this.cfg.proposalTtlDays ?? DEFAULTS.proposalTtlDays,
      minClientVersion: this.cfg.minClientVersion ?? DEFAULTS.minClientVersion,
      ...(this.cfg.maxClientVersion ? { maxClientVersion: this.cfg.maxClientVersion } : {}),
      engineMajor,
    });
    if (!bundle) return { aggregate, research, bundleId: null };
    if (!this.store.bundle(bundle.bundleId)) {
      this.store.saveBundle({ bundleId: bundle.bundleId, bundle, createdAt: at });
      this.store.audit({
        at,
        kind: "bundle",
        bundleId: bundle.bundleId,
        detail: {
          candidates: bundle.candidates.map((c) => c.id),
          proposals: (bundle.proposals ?? []).map((p) => p.id),
          fixtures: bundle.fixtures.length,
        },
      });
    }
    return { aggregate, research, bundleId: bundle.bundleId };
  }

  /** 客户端拉取：只返回未过期且与客户端版本/引擎主版本兼容的反馈包。 */
  pullBundles(query: { installationId?: string; clientVersion?: string; engineMajor?: number }): { bundles: BuiltinBundle[] } {
    const now = this.now();
    const bundles = this.store
      .bundles()
      .map((b) => b.bundle)
      .filter((b) => Date.parse(b.expiresAt) > now)
      .filter((b) => query.engineMajor === undefined || b.compatibility.engineMajor === query.engineMajor)
      .filter((b) => {
        if (!query.clientVersion) return true;
        const min = cmpVersion(query.clientVersion, b.compatibility.minClient);
        if (min === null || min < 0) return false;
        if (b.compatibility.maxClient) {
          const max = cmpVersion(query.clientVersion, b.compatibility.maxClient);
          if (max === null || max > 0) return false;
        }
        return true;
      })
      .sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt));
    this.store.audit({
      at: new Date(now).toISOString(),
      kind: "pull",
      ...(query.installationId ? { installationId: query.installationId } : {}),
      detail: { count: bundles.length, clientVersion: query.clientVersion ?? null, engineMajor: query.engineMajor ?? null },
    });
    return { bundles };
  }

  /** 客户端安装回执（可选）：记录安装/拒绝结果供审计。 */
  receipt(bundleId: string, body: { installationId?: string; status?: string; reason?: string }): { ok: boolean; error?: string } {
    const bundle = this.store.bundle(bundleId);
    if (!bundle) return { ok: false, error: "unknown_bundle" };
    const at = new Date(this.now()).toISOString();
    if (
      !body ||
      !["installed", "rejected"].includes(body.status ?? "") ||
      !Object.values(this.cfg.clientInstallations).includes(body.installationId ?? "")
    )
      return { ok: false, error: "bad_receipt" };
    const status = body.status!;
    if (body.reason && !/^[a-z_]{1,40}$/.test(body.reason)) return { ok: false, error: "bad_reason" };
    const installationId = typeof body.installationId === "string" ? body.installationId : "";
    if (this.store.receipts().some((r) => r.bundleId === bundleId && r.installationId === installationId && r.status === status))
      return { ok: true };
    this.store.addReceipt({ bundleId, installationId, status, ...(body.reason ? { reason: body.reason } : {}), at });
    this.store.audit({
      at,
      kind: "receipt",
      bundleId,
      ...(installationId ? { installationId } : {}),
      detail: { status, ...(body.reason ? { reason: body.reason } : {}) },
    });
    return { ok: true };
  }

  status(): {
    packages: number;
    installs: number;
    bundles: number;
    research: number;
    receipts: number;
    aggregate: AggregateResult | null;
  } {
    return {
      packages: this.store.packages().length,
      installs: Object.keys(this.store.installations()).length,
      bundles: this.store.bundles().length,
      research: this.store.research().length,
      receipts: this.store.receipts().length,
      aggregate: (this.store.latestAggregate() as AggregateResult | null) ?? null,
    };
  }

  researchItems(): ResearchItem[] {
    return this.store.research();
  }

  auditLog(): AuditEntry[] {
    return this.store.readAudit();
  }

  bundleRecords(): BuiltinBundle[] {
    return this.store.bundles().map((b) => b.bundle);
  }
}
