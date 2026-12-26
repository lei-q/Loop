import { DIAGNOSTIC_TTL, validSubmission } from "../../engine/src/feedback/diagnostic-report.ts";
import { aggregatePackages, researchFromClusters, type AggregateResult, type PublishedRoute } from "./aggregate.ts";
import { buildAppBundles, buildBundleFromAggregate } from "./bundle.ts";
import { compare } from "./evaluation.ts";
import { effectKey, searchProfiles, validEffect, type Effect, type Opportunity } from "../../engine/src/feedback/effect.ts";
import {
  appHashOf,
  cmpVersion,
  PROTOCOL_VERSION,
  shortHash,
  sha256Hex,
  canonicalJson,
  signEd25519,
  type BuiltinBundle,
  type CloudEvolutionPackage,
  type CloudIngestResponse,
} from "./protocol.ts";
import { CloudStore, type AuditEntry, type InstallationRecord, type ResearchItem, type Usage } from "./store.ts";
import { validatePackageServer } from "./validate.ts";
import { DEFAULT_ROLLOUT, initialRelease, inCohort, pauseIfRegressed, releaseDecision, releaseEffects, releaseMetrics, rolloutHealth, type Member, type ReleaseAction, type RolloutPolicy } from "./release.ts";

/**
 * 云端进化服务（P0 本地实现）：接收上报包 → 服务端二次校验/隐私门 → 幂等入库 →
 * 跨客户端聚合 → 失败研究 → 构建并签名反馈包 → 客户端拉取与回执。
 */

export interface CloudServiceConfig {
  clientServiceToken?: string;
  registration?: boolean;
  members?: Array<Member & { token: string }>;
  rollout?: Partial<RolloutPolicy>;
  retentionDays?: number;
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
  minCandidateRate?: number;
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

interface ReceiptInput {
  effect?: Effect;
  installationId?: string;
  status?: string;
  reason?: string;
  sinceMs?: number;
  throughMs?: number;
  counters?: Usage;
}

function validUsage(value: Usage | undefined): value is Usage {
  if (!value || Object.keys(value).sort().join(" ") !== "costMicros decisions durationMs failed fallback incident priced success verified") return false;
  if (Object.values(value).some(v => !Number.isSafeInteger(v) || v < 0)) return false;
  const runs = value.success + value.failed + value.fallback;
  return runs > 0 && runs <= 1_000_000 && value.priced <= runs && value.verified <= runs && value.verified >= value.success &&
    value.incident <= runs && value.decisions <= runs * 10_000 && value.durationMs <= runs * DAY_MS && value.costMicros <= value.priced * 1_000_000_000;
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
  private readonly policy: RolloutPolicy;
  private readonly store: CloudStore;
  private readonly cfg: CloudServiceConfig;
  private readonly now: () => number;

  constructor(config: CloudServiceConfig) {
    this.policy = { ...DEFAULT_ROLLOUT, ...config.rollout, requireBaseline: !!config.clientServiceToken || config.rollout?.requireBaseline === true };
    if (config.minCandidateRate !== undefined && (!Number.isFinite(config.minCandidateRate) || config.minCandidateRate <= 0 || config.minCandidateRate > 1))
      throw Error("无效的候选成功率");
    if (config.minInstalls !== undefined && (!Number.isSafeInteger(config.minInstalls) || config.minInstalls < 2))
      throw Error("候选至少需要两个独立来源");
    if (!Number.isSafeInteger(this.policy.minInstalls) || this.policy.minInstalls < 1 ||
        [this.policy.baselineSuccessRate, this.policy.maxSuccessDrop].some(n => n !== undefined && (!Number.isFinite(n) || n < 0 || n > 1)) ||
        (this.policy.maxSuccessDrop !== undefined && this.policy.baselineSuccessRate === undefined && !this.policy.requireBaseline) ||
        (this.policy.baselineCostMicros !== undefined && (!Number.isSafeInteger(this.policy.baselineCostMicros) || this.policy.baselineCostMicros < 0)) ||
        !Array.isArray(this.policy.internal) || this.policy.internal.some(id => typeof id !== "string" || !/^anon-[0-9a-f]{24}$/.test(id)) ||
        (this.policy.internalControl !== undefined && (!Array.isArray(this.policy.internalControl) ||
          this.policy.internalControl.some(id=>typeof id !== "string" || !/^anon-[0-9a-f]{24}$/.test(id) || this.policy.internal.includes(id)))) ||
        [config.bundleTtlDays,config.proposalTtlDays].some(n=>n!==undefined && (!Number.isSafeInteger(n) || n<1)) ||
        (config.retentionDays !== undefined && (!Number.isSafeInteger(config.retentionDays) || config.retentionDays < 1)) ||
        !Number.isFinite(this.policy.maxCostIncrease) || this.policy.maxCostIncrease < 0 ||
        !Number.isSafeInteger(this.policy.observationMs) || this.policy.observationMs < 0 ||
        !Number.isFinite(this.policy.minSuccessRate) || !(this.policy.minSuccessRate > 0 && this.policy.minSuccessRate <= 1)) throw Error("无效的灰度策略");
    const members = config.members ?? [];
    if (config.clientServiceToken !== undefined &&
        (typeof config.clientServiceToken !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(config.clientServiceToken) || members.some(m => m.token === config.clientServiceToken) ||
          !config.registration || !members.length)) throw Error("生产网关需要独立凭据、安装登记和管理成员");
    if (members.some(m => typeof m.name !== "string" || !m.name.trim() || typeof m.token !== "string" || m.token.length < 24 ||
          !["viewer", "reviewer", "publisher"].includes(m.role)) ||
        new Set(members.map(m => m.name)).size !== members.length || new Set(members.map(m => m.token)).size !== members.length) {
      throw Error("进化服务成员的名称、角色或凭据无效或重复");
    }
    this.cfg = config;
    this.store = new CloudStore(config.dataDir);
    this.now = config.now ?? (() => Date.now());
  }

  get dataDir(): string {
    return this.cfg.dataDir;
  }

  resolveIdentity(keyId: string) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(keyId)) return null;
    const saved = this.store.identity(keyId);
    if (saved) return saved.revoked ? null : saved;
    if (!Object.hasOwn(this.cfg.clientInstallations, keyId) || !Object.hasOwn(this.cfg.clientPublicKeys, keyId)) return null;
    return { installationId: this.cfg.clientInstallations[keyId]!, publicKey: this.cfg.clientPublicKeys[keyId]!, revoked: false };
  }

  revokedIdentity(keyId: string) {
    const record = this.store.identity(keyId);
    return record?.revoked ? record : null;
  }

  register(keyId: string, installationId: string, publicKey: string): boolean {
    if (!this.cfg.registration || !/^anon-[a-f0-9]{24}$/.test(installationId) || keyId !== "inst-" + installationId.slice(5)) return false;
    return this.store.transaction(() => {
      const prior = this.store.identity(keyId) ?? this.resolveIdentity(keyId);
      if (prior) return !prior.revoked && prior.publicKey === publicKey && prior.installationId === installationId;
      this.store.saveIdentity(keyId, { installationId, publicKey, revoked: false });
      this.store.audit({ kind: "register", installationId, at: new Date(this.now()).toISOString() });
      return true;
    });
  }

  changeIdentity(keyId: string, previousKey: string, nextKey?: string): boolean {
    return this.store.transaction(() => {
      const current = this.resolveIdentity(keyId);
      if (!current) return !nextKey && this.revokedIdentity(keyId)?.publicKey === previousKey;
      if (current.publicKey !== previousKey) return false;
      if (nextKey === current.publicKey) return true;
      this.store.saveIdentity(keyId, { ...current, publicKey: nextKey ?? current.publicKey, revoked: !nextKey });
      this.store.audit({ kind: nextKey ? "rotate" : "revoke", installationId: current.installationId, at: new Date(this.now()).toISOString() });
      return true;
    });
  }

  knownIdentity(keyId: string) {
    return !!this.store.identity(keyId) || Object.hasOwn(this.cfg.clientInstallations, keyId);
  }

  /** 主动诊断独立留存。单次授权只绑定已预览内容，不进入常规贡献与分发。 */
  diagnostic(installationId: string, op: string, body: Record<string, unknown>) {
    return this.store.transaction(() => {
      const now = this.now();
      const at = new Date(now).toISOString();
      const bad = { ok: false };
      if (body?.installationId !== installationId) return bad;
      const rows = this.store.diagnostics(now, installationId);
      if (op === "history" && Object.keys(body).length === 1) {
        return {
          ok: true,
          history: rows
            .map(({ report, receivedAt, expiresAt, approval }) => ({
              id: report.id,
              receivedAt,
              expiresAt,
              training: approval.training,
            })),
        };
      }
      if (
        op === "withdraw" &&
        Object.keys(body).length === 2 &&
        typeof body.id === "string" &&
        /^diag-[a-f0-9]{24}$/.test(body.id)
      ) {
        if (!rows.some((r) => r.report.id === body.id)) return { ok: true };
        this.store.withdrawDiagnostic(installationId, body.id, now);
        this.store.audit({ kind: "diagnostic", installationId, at, detail: { op } });
        return { ok: true };
      }
      if (op !== "submit" || !validSubmission(body, now)) return bad;
      const { report, approval } = body;
      const withdrawn = this.store.diagnosticWithdrawn(installationId, report.id);
      if (approval.previewedAt <= Math.max(withdrawn, this.store.erasedThrough(installationId))) return bad;
      const saved = rows.find((r) => r.report.id === report.id);
      if (saved) {
        if (saved.approval.digest !== approval.digest || saved.approval.training !== approval.training) return bad;
        return { ok: true, expiresAt: saved.expiresAt, duplicate: true };
      }
      if (rows.length >= 20) return bad;
      const expiresAt = now + DIAGNOSTIC_TTL;
      this.store.saveDiagnostic({ ...body, receivedAt: now, expiresAt });
      this.store.audit({ kind: "diagnostic", installationId, at, detail: { op } });
      return { ok: true, expiresAt };
    });
  }

  eraseFeedback(keyId: string, installationId: string, through: number) {
    return this.store.transaction(() => {
      const now = this.now();
      if (this.resolveIdentity(keyId)?.installationId !== installationId || !Number.isSafeInteger(through) ||
          through < 1 || through > now + 300_000) return { ok: false };
      if (this.store.erasedThrough(installationId) >= through) return { ok: true, duplicate: true };
      const old = this.store.latestAggregate() as AggregateResult | null;
      const affected = new Set(old?.skills.filter(s => s.installs.includes(installationId)).map(s => s.id));
      const deleted = this.store.eraseFeedback(installationId, through);
      const { aggregate } = this.aggregate(now);
      const trusted = new Set(aggregate.skills.filter(s => s.status === "candidate").map(s => s.id));
      for (const bundle of this.bundleRecords()) {
        if (!bundle.candidates.some(c => affected.has(c.id) && !trusted.has(c.id))) continue;
        const current = this.store.release(bundle.bundleId) ?? initialRelease(bundle);
        if (current.stage === "withdrawn") continue;
        const at = new Date(now).toISOString();
        const revision = current.revision + 1;
        this.store.saveRelease({ ...current, at, stage: "withdrawn", revision });
        this.store.audit({ kind: "release", at, bundleId: bundle.bundleId,
          detail: { actor: "贡献撤回后证据不足", action: "withdraw", revision, stage: "withdrawn" } });
      }
      this.store.audit({ at: new Date(now).toISOString(), kind: "erase", detail: deleted });
      return { ok: true, ...deleted };
    });
  }

  /** 接收一个客户端上报包；所有应用层结果都以 CloudIngestResponse 形式返回。 */
  ingest(input: { headers: Record<string, string | undefined>; rawBody: string }): IngestResult {
    return this.store.transaction(() => this.ingestOnce(input));
  }

  private ingestOnce(input: { headers: Record<string, string | undefined>; rawBody: string }): IngestResult {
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

    const keyId = pkgObj?.integrity?.signature?.keyId;
    const identity = typeof keyId === "string" ? this.resolveIdentity(keyId) : null;
    const checked = validatePackageServer(parsed, {
      now,
      clientPublicKeys: identity && keyId ? { [keyId]: identity.publicKey } : {},
      ...(this.cfg.maxPackageBytes !== undefined ? { maxBytes: this.cfg.maxPackageBytes } : {}),
    });
    if (!checked.ok) return this.rejected(installationId, checked.code, checked.reason, at, packageId);
    const pkg = checked.pkg;

    if (identity?.installationId !== pkg.installation.anonymousId) {
      return this.rejected(null, "wrong_installation", "安装公钥不匹配", at);
    }
    const erased = this.store.erasedThrough(identity.installationId);
    if (erased && Date.parse(pkg.sampleWindow.from) <= erased) {
      return this.rejected(null, "erased", "已撤销的时间范围", at);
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
    return this.store.transaction(() => this.aggregate(now));
  }

  private aggregate(now: number): { aggregate: AggregateResult; research: ResearchItem[]; bundleId: string | null } {
    const at = new Date(now).toISOString();
    this.store.prune(new Date(now - (this.cfg.retentionDays ?? 30) * DAY_MS).toISOString());
    // 端侧周期包是累计快照，同安装/作用域/版本只累计最新一期。
    const snapshots = new Map<string, ReturnType<CloudStore["packages"]>[number]>();
    const observed = new Map<string, Map<string, string>>();
    for (const p of this.store.packages()) {
      const times = observed.get(p.installationId) ?? new Map<string, string>();
      for (const sample of p.pkg.cases ?? []) {
        const previous = times.get(sample.runId);
        if (!previous || p.receivedAt < previous) times.set(sample.runId, p.receivedAt);
      }
      observed.set(p.installationId, times);
      const { installation, app } = p.pkg;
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
      firstObserved: observed.get(p.installationId),
    }));
    const minInstalls = this.cfg.minInstalls ?? DEFAULTS.minInstalls;
    const researchMinCount = this.cfg.researchMinCount ?? DEFAULTS.researchMinCount;
    const published: PublishedRoute[] = [];
    const lastAggregate = this.store.latestAggregate() as AggregateResult | null;
    const active = this.store.releases().filter(r => r.stage === "live" || r.stage === "internal");
    for (const release of active) {
      const record = this.store.bundle(release.bundleId);
      if (!record?.bundle.manifest || Date.parse(record.bundle.expiresAt) <= now) continue;
      const { appHash } = record.bundle.manifest;
      for (const { id, navigation } of record.bundle.candidates) {
        if (!navigation) continue;
        const scope = record.routes?.[id] ?? lastAggregate?.skills.find(s => s.id === id);
        if (scope) published.push({ id, appHash, navigation, group: scope.group, knowledgeVersion: scope.knowledgeVersion });
      }
    }
    const aggregate = aggregatePackages(contributions, {
      generatedAt: at, minInstalls, researchMinCount, minCandidateRate: this.cfg.minCandidateRate, published,
    });
    this.store.saveAggregate(aggregate);
    const supported = new Set(aggregate.skills.filter(s => s.status === "candidate").map(s => s.id));
    const weakened = new Set(aggregate.navigationIssues.flatMap(issue => issue.affected).filter(id => !supported.has(id)));
    if (weakened.size) {
      for (const release of active) {
        const current = this.store.bundle(release.bundleId);
        if (current?.bundle.candidates.some(c => weakened.has(c.id)) && Date.parse(current.bundle.expiresAt) > now) {
          releaseDecision(this.store, { action: "pause", bundleId: release.bundleId, revision: release.revision },
            { role: "publisher", name: "入口反例触发暂停" }, now, this.policy);
        }
      }
    }

    const research = researchFromClusters(aggregate.clusters, { now: at, minInstalls, researchMinCount });
    this.store.saveResearch(research);

    const config = {
      bundleKeyId: this.cfg.bundleKeyId,
      bundlePrivateKeyPem: this.cfg.bundlePrivateKeyPem,
      now,
      ttlDays: this.cfg.bundleTtlDays ?? DEFAULTS.bundleTtlDays,
      proposalTtlDays: this.cfg.proposalTtlDays ?? DEFAULTS.proposalTtlDays,
      minClientVersion: this.cfg.minClientVersion ?? DEFAULTS.minClientVersion,
      ...(this.cfg.maxClientVersion ? { maxClientVersion: this.cfg.maxClientVersion } : {}),
      ...(this.cfg.engineMajor !== undefined ? { engineMajor: this.cfg.engineMajor } : {}),
    };
    const bundles = buildAppBundles(aggregate, research, config);
    const issued: string[] = [];
    for (const proposed of bundles) {
      let bundle = proposed;
      let previous = this.store.bundle(proposed.bundleId);
      while (previous?.successor) {
        const next = this.store.bundle(previous.successor);
        if (!next || next.renews !== previous.bundleId || next.createdAt <= previous.createdAt) throw Error("续发链不完整");
        previous = next;
      }
      if (previous) {
        if (Date.parse(previous.bundle.expiresAt) > now) {
          issued.push(previous.bundleId);
          continue;
        }
        const stage = this.store.release(previous.bundleId)?.stage;
        if (stage === "withdrawn" || stage === "rejected" || stage === "paused" || !proposed.candidates.length) continue;
        const ids = new Set(proposed.candidates.map(c => c.id));
        const skills = aggregate.skills.filter(s => ids.has(s.id));
        // 每个候选都要有新的独立观测。晚到的旧快照和相同样本重传不能延长有效期。
        const previousAt = previous.createdAt;
        const fresh = skills.every(skill =>
          Object.values(skill.evidenceAt).filter(time => time > previousAt).length >= minInstalls);
        if (!fresh) continue;
        const items = research.filter(r => r.app === proposed.manifest?.appHash &&
          Number(r.clusterKey.split(".")[0]) === proposed.compatibility.engineMajor);
        const renewal = buildBundleFromAggregate({ skills }, items, {
          ...config, engineMajor: proposed.compatibility.engineMajor, renews: previous.bundleId,
        });
        if (!renewal) continue;
        bundle = renewal;
        this.store.saveBundle({ ...previous, successor: bundle.bundleId });
        this.store.saveRelease(initialRelease(bundle));
      }
      issued.push(bundle.bundleId);
      const ids = new Set(bundle.candidates.map(c => c.id));
      const routes = Object.fromEntries(aggregate.skills.filter(s => s.navigation && ids.has(s.id))
        .map(({ id, group, knowledgeVersion }) => [id, { group, knowledgeVersion }]));
      this.store.saveBundle({ bundleId: bundle.bundleId, bundle, routes, createdAt: at, ...(previous ? { renews: previous.bundleId } : {}) });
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
    return { aggregate, research, bundleId: issued[0] ?? null };
  }

  close(): void { this.store.close(); }

  /** 观察窗口可能在最后一条回执之后结束。下一次拉取或变更发布状态之前复核。 */
  private checkRollouts(now: number) {
    for (const release of this.store.releases()) {
      if (now - Date.parse(release.at) >= this.policy.observationMs) pauseIfRegressed(this.store, release, now, this.policy);
    }
  }

  maintain() {
    this.store.transaction(() => {
      const now = this.now();
      this.store.pruneDiagnostics(now);
      const last = (this.store.latestAggregate() as AggregateResult | null)?.generatedAt;
      if (!last || now - Date.parse(last) >= DAY_MS) this.aggregate(now);
      this.checkRollouts(now);
    });
  }

  manage(op: ReleaseAction, actor: Member) {
    return this.store.transaction(() => {
      const now = this.now();
      this.checkRollouts(now);
      return releaseDecision(this.store, op, actor, now, this.policy);
    });
  }

  overview(actor: Member) {
    const names = new Map([["com.xingin.xhs", "小红书"], ["com.ss.android.ugc.aweme", "抖音"],
      ["com.sankuai.meituan", "美团"], ["com.tencent.mm", "微信"]].map(([pkg, name]) => [appHashOf(pkg!), name!]));
    const appName = (hash: string | null) => hash ? names.get(hash) ?? hash : "跨应用";
    const { aggregate, ...counts } = this.status();
    function versions(group: string) {
      const [engine, client, , version] = group.split("|");
      return { engine: engine!, client: client!, version: version || null };
    }
    const research = new Map(this.researchItems().map(item => [item.clusterKey, item]));
    return {
      actor, counts, generatedAt: aggregate?.generatedAt ?? null, totals: aggregate?.totals ?? null,
      versions: (aggregate?.buckets ?? []).map(({ key, ...row }) => ({ ...row, group: shortHash(key),
        app: appName(key.split("|")[2] || null), version: key.split("|")[3] || null })),
      diagnostics: actor.role === "reviewer" ? this.store.diagnostics(this.now()).map(r => ({
        report:r.report, app:appName(r.report.appHash), receivedAt:r.receivedAt, expiresAt:r.expiresAt, training:r.approval.training,
      })) : [],
      changes: (aggregate?.changes ?? []).map(change => ({ ...change,
        cases: change.cases.map(({ appHash, ...row }) => ({ ...row, app: appName(appHash) })),
      })),
      issues: (aggregate?.clusters ?? []).map(c => ({ id: shortHash(c.key), app: appName(c.app), ...versions(c.key),
        count: c.count, installs: c.installs.length, primary: c.primary, status: c.status,
        candidates: (aggregate?.skills ?? []).filter(s => s.appHash === c.app && c.key.startsWith(s.group + "|"))
          .map(s => s.id),
        suggestion: research.get(c.key)?.suggestion ?? null, regression: research.get(c.key)?.regression ?? null })),
      navigationIssues: (aggregate?.navigationIssues ?? []).map(({ appHash, ...issue }) => ({ ...issue, app: appName(appHash) })),
      candidates: (aggregate?.skills ?? []).map(skill => ({ id: skill.id, app: appName(skill.appHash), ...versions(skill.group),
        successRate: skill.successRate, failedInstalls: skill.failedInstalls,
        platforms: skill.platforms?.length ?? 0, knowledgeVersion: skill.knowledgeVersion ?? null,
        installs: skill.installs.length, success: skill.successRuns, failed: skill.failRuns, status: skill.status,
        navigation: skill.navigation, steps: skill.steps.map(s => String(s.target?.text ?? s.primitive)) })),
      releases: this.bundleRecords().reverse().map(bundle => {
        const saved = this.store.release(bundle.bundleId) ?? initialRelease(bundle);
        const { baseline: _baseline, baselineSince: _since, ...release } = saved;
        const health = saved.pausedHealth ?? rolloutHealth(this.store, saved, this.now(), this.policy);
        const evaluation = release.reportId && this.store.evaluation(release.reportId);
        return { ...release, health, renews: this.store.bundle(bundle.bundleId)?.renews, expires: bundle.expiresAt,
          expired: Date.parse(bundle.expiresAt) <= this.now(), candidates: bundle.candidates.map(c => c.id),
          digest: sha256Hex(canonicalJson(bundle)), requiresReport: bundle.candidates.some(c => c.navigation),
          comparison: evaluation ? compare(evaluation, bundle) : null,
          entries: bundle.candidates.map(c => {
            const fixtures = bundle.fixtures.filter(f => (f as { candidateId?: string }).candidateId === c.id);
            const hash = (fixtures[0] as { appHash?: string } | undefined)?.appHash;
            return { id: c.id, rollback: c.rollbackId, app: appName(hash ?? null), navigation: c.navigation,
              samples: fixtures.length, steps: (c.payload as { steps?: { primitive: string; target?: { text?: string } }[] }).steps
                ?.map(s => s.target?.text ?? s.primitive) ?? [] };
          }),
          metrics: releaseMetrics(this.store, release), effects:releaseEffects(this.store,bundle.bundleId), fixtures: bundle.fixtures.length };
      }),
      audit: this.auditLog().filter(a => a.kind === "release").slice(-100).reverse(),
    };
  }

  /** 有新用户导航特征的包必须先过审核和内测，旧的本机联调服务仍可发送旧格式候选。 */
  pullBundles(query: { installationId?: string; clientVersion?: string; engineMajor?: number; appHash?: string }): {
    bundles: BuiltinBundle[]; opportunity?: Opportunity & {keyId:string;signature:string};
  } {
    return this.store.transaction(() => this.selectBundles(query));
  }

  private selectBundles(query: Parameters<EvolutionCloudService["pullBundles"]>[0]) {
    const now = this.now();
    this.checkRollouts(now);
    const compatible = this.store
      .bundles()
      .map((b) => b.bundle)
      .filter(b => {
        const release = this.store.release(b.bundleId);
        if (!release && !this.cfg.registration && !this.cfg.members && !b.candidates.some(c => c.navigation)) return true;
        return !!release && !!query.installationId && (release.stage === "live" || inCohort(release, query.installationId, this.policy) ||
          (release.stage === "internal" && this.policy.internalControl?.includes(query.installationId)));
      })
      .filter((b) => Date.parse(b.expiresAt) > now)
      .filter(b => {
        if (!query.appHash) return true;
        if (b.manifest) return b.manifest.appHash === query.appHash;
        return b.fixtures.length > 0 && b.fixtures.every(f => (f as { appHash?: string })?.appHash === query.appHash);
      })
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
    const bundles = compatible.filter(b => {
      const release = this.store.release(b.bundleId);
      return !release || inCohort(release, query.installationId!, this.policy);
    });
    const { installationId, appHash } = query;
    const newest = compatible[0];
    const receipts = installationId ? this.store.receipts().filter(r => r.installationId === installationId) : [];
    const at = new Date(now).toISOString();
    let opportunity;
    if (newest && installationId && appHash && newest.manifest?.appHash === appHash) {
      const { bundleId } = newest;
      const release = this.store.release(bundleId);
      const profiles = searchProfiles(newest.candidates);
      if (release && profiles.length) {
        const arm = inCohort(release, installationId, this.policy) ? "update" : "control";
        const { revision } = release;
        const history = receipts.filter(r => r.bundleId === bundleId);
        const prior = history.find(r => r.status === "available" && r.revision === revision);
        // 更改内测名单时，不能把已领包的安装重新当成空白对照，也不能混用同一批次的两个组别。
        const exposed = history.some(r => ["offered", "downloaded", "installed"].includes(r.status));
        if ((!prior || prior.arm === arm) && !(arm === "control" && exposed)) {
          const record: Opportunity & { keyId: string } = {
            appHash, installationId, bundleId, revision, arm, profiles,
            expires: Date.parse(newest.expiresAt), keyId: this.cfg.bundleKeyId,
          };
          opportunity = { ...record, signature: signEd25519(this.cfg.bundlePrivateKeyPem, Buffer.from(canonicalJson(record))) };
          if (!prior) this.store.addReceipt({ installationId, status: "available", bundleId, revision, arm, at });
        }
      }
    }
    const offered = bundles[0]?.bundleId;
    if (installationId && offered && this.store.release(offered) &&
        !receipts.some(r => r.bundleId === offered && ["offered", "downloaded"].includes(r.status))) {
      this.store.addReceipt({ bundleId: offered, installationId, status: "offered", at });
    }
    this.store.audit({
      at: new Date(now).toISOString(),
      kind: "pull",
      ...(query.installationId ? { installationId: query.installationId } : {}),
      detail: { count: bundles.length, clientVersion: query.clientVersion ?? null, engineMajor: query.engineMajor ?? null },
    });
    return { bundles, ...(opportunity ? { opportunity } : {}) };
  }

  /** 撤回单与更新包独立，离线设备即使没有可下载的新包也能收到撤回。 */
  withdrawals() {
    const ids = this.store.releases().filter(r => r.stage === "withdrawn").map(r => r.bundleId).sort();
    const body = { kind: "withdrawals", keyId: this.cfg.bundleKeyId, ids };
    return { ...body, signature: signEd25519(this.cfg.bundlePrivateKeyPem, Buffer.from(canonicalJson(body))) };
  }

  /** 客户端安装回执（可选）：记录安装/拒绝结果供审计。 */
  receipt(bundleId: string, body: ReceiptInput): { ok: boolean; error?: string } {
    return this.store.transaction(() => this.acceptReceipt(bundleId, body));
  }

  private acceptReceipt(bundleId: string, body: ReceiptInput): { ok: boolean; error?: string } {
    const bundle = this.store.bundle(bundleId);
    if (!bundle) return { ok: false, error: "unknown_bundle" };
    const at = new Date(this.now()).toISOString();
    if (
      !body || typeof body.installationId !== "string" ||
      !["installed", "rejected", "usage", "reverted", "effect"].includes(body.status ?? "") ||
      (!Object.values(this.cfg.clientInstallations).includes(body.installationId ?? "") &&
        this.resolveIdentity("inst-" + String(body.installationId).slice(5))?.installationId !== body.installationId)
    )
      return { ok: false, error: "bad_receipt" };
    const status = body.status!;
    if (body.reason && !/^[a-z_]{1,40}$/.test(body.reason)) return { ok: false, error: "bad_reason" };
    const installationId = typeof body.installationId === "string" ? body.installationId : "";
    const release = this.store.release(bundleId);
    const receipts = this.store.receipts().filter(r => r.bundleId === bundleId && r.installationId === installationId);
    if (status === "effect") {
      const { sinceMs, throughMs, effect } = body;
      if (
        !validEffect(effect) ||
        !Number.isSafeInteger(sinceMs) ||
        !Number.isSafeInteger(throughMs) ||
        !sinceMs ||
        !throughMs ||
        sinceMs > throughMs ||
        sinceMs < 1 ||
        throughMs > this.now() + 300_000 ||
        Object.keys(body).sort().join(" ") !== "effect installationId sinceMs status throughMs"
      )
        return { ok: false, error: "bad_effect" };
      if (sinceMs <= this.store.erasedThrough(installationId)) return { ok: false, error: "erased" };
      const offered = receipts.find((r) => r.status === "available" && r.revision === effect.revision);
      if (!offered?.arm || !release || sinceMs + 300_000 < Date.parse(offered.at))
        return { ok: false, error: "not_in_cohort" };
      const supported = searchProfiles(bundle.bundle.candidates).some(
        (p) => p.version === effect.version && p.layout === effect.layout && p.language === effect.language,
      );
      if (
        !supported ||
        (offered.arm === "control" && effect.hit) ||
        (effect.hit && !receipts.some((r) => r.status === "installed"))
      ) {
        return { ok: false, error: "bad_effect" };
      }
      const prior = receipts.find((r) => r.effect && effectKey(r.effect) === effectKey(effect));
      if (prior && (throughMs <= prior.throughMs! || sinceMs < prior.sinceMs!)) return { ok: true };
      if (throughMs > Date.parse(bundle.bundle.expiresAt)) return { ok: false, error: "bad_effect" };
      this.store.addReceipt({ installationId, status, bundleId, arm: offered.arm, effect, sinceMs, throughMs, at });
      if (effect.revision === release.revision) {
        pauseIfRegressed(this.store, release, this.now(), this.policy);
      }
      return { ok: true };
    }
    if (release && !receipts.some(r => r.status === "offered" || r.status === "downloaded")) {
      // 删除反馈或留存清理后，客户端仍须完成离线撤回，避免补写已删除的回执。
      if (release.stage === "withdrawn" && status === "reverted") return { ok: true };
      return { ok: false, error: "not_in_cohort" };
    }
    if (status === "usage") {
      const { counters, sinceMs, throughMs } = body;
      if (sinceMs !== undefined && sinceMs <= this.store.erasedThrough(installationId)) return { ok: false, error: "erased" };
      if (!validUsage(counters) || !Number.isSafeInteger(sinceMs) || !Number.isSafeInteger(throughMs) || !sinceMs || !throughMs ||
          sinceMs > throughMs || sinceMs < 1 || throughMs > this.now() + 300_000 || !receipts.some(r => r.status === "installed") ||
          Object.keys(body).some(k => !["installationId", "status", "counters", "sinceMs", "throughMs"].includes(k))) {
        return { ok: false, error: "bad_usage" };
      }
      const prior = receipts.find(r => r.status === "usage");
      const stale = prior && (throughMs <= prior.throughMs! || sinceMs < prior.sinceMs!);
      if (!stale) this.store.addReceipt({ installationId, status, bundleId, counters, sinceMs, throughMs, at });
      if (counters.incident && release) {
        releaseDecision(this.store, { action: "withdraw", revision: release.revision, bundleId }, { role: "publisher", name: "保护性撤回" }, this.now(), this.policy);
      } else if (release) {
        pauseIfRegressed(this.store, release, this.now(), this.policy);
      }
      return { ok: true };
    }
    if (Object.keys(body).some(k => !["installationId", "status", "reason"].includes(k))) return { ok: false, error: "bad_receipt" };
    if (receipts.some(r => r.status === status))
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
