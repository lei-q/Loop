import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import {
  MAX_CLOUD_PACKAGE_BYTES,
  validateCloudPackage,
  type CloudEvolutionPackage,
  type CloudIngestResponse,
  type CloudRejectCode,
  type CloudSigner,
} from "./cloud-contract.ts";

/**
 * 云端大回流 outbox（12-15 计划 Task 8，P0：只用注入的 fake uploader，不自己发 HTTP）。
 *
 * - 入队前先过出站规则（schema/allowlist/PII/大小/时间窗/摘要/签名），不合格的包不落盘并给出原因；
 * - 同一 packageId 不重复入队，也不重复发送；pending 有总量与字节上限，每日有上传上限；
 * - 云端响应 accepted/duplicate → sent/，retryable → 留在 pending 按指数退避重试，
 *   rejected → quarantine/ 并保留本地原因；被篡改的 pending 包直接隔离、不交给 uploader。
 */

export interface CloudUploader {
  upload(pkg: CloudEvolutionPackage): Promise<CloudIngestResponse>;
}

export interface CloudOutboxOptions {
  dir: string;
  now?: () => number;
  publicKeys?: Record<string, KeyObject | string>;
  requireSignature?: boolean;
  rotation?: { anonymousId: string; signer: CloudSigner; previousKeys: {publicKey:string; until:number}[] };
  maxPending?: number;
  maxPendingBytes?: number;
  maxPackageBytes?: number;
  dailyUploadLimit?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

export type OutboxEnqueueResult =
  | { ok: true; packageId: string; duplicate: boolean }
  | { ok: false; code: CloudRejectCode | "pending_full" | "quarantined" | "io_error"; reason: string };

export interface OutboxUploadSummary {
  uploaded: number;
  duplicate: number;
  retryable: number;
  rejected: number;
  skipped: number;
}

export interface OutboxStatus {
  pending: number;
  sent: number;
  quarantine: number;
}

interface PendingMeta {
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string;
  lastAttemptAt: string;
}

interface SentMeta {
  feedbackId: string;
  uploadedAt: string;
  status: "accepted" | "duplicate";
}

interface QuarantineMeta {
  code: string;
  reason: string;
  at: string;
}

interface DayState {
  day: string;
  uploaded: number;
}

const DEFAULTS = {
  maxPending: 50,
  maxPendingBytes: 20 * 1024 * 1024,
  dailyUploadLimit: 20,
  backoffBaseMs: 5 * 60 * 1000,
  backoffMaxMs: 24 * 60 * 60 * 1000,
};

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function isIngestResponse(v: unknown): v is CloudIngestResponse {
  if (!v || typeof v !== "object") return false;
  const { status, feedbackId, code, reason, retryAfterSeconds } = v as Record<string, unknown>;
  if (status === "accepted" || status === "duplicate") return typeof feedbackId === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(feedbackId);
  if (typeof reason !== "string") return false;
  if (status === "rejected") return typeof code === "string";
  return status === "retryable" && (retryAfterSeconds === undefined || (typeof retryAfterSeconds === "number" && retryAfterSeconds >= 0 && retryAfterSeconds <= 86400));
}

export class CloudOutbox {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly publicKeys: Record<string, KeyObject | string>;
  private readonly requireSignature: boolean;
  private readonly rotation: CloudOutboxOptions["rotation"];
  private readonly maxPending: number;
  private readonly maxPendingBytes: number;
  private readonly maxPackageBytes: number;
  private readonly dailyUploadLimit: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;

  constructor(opts: CloudOutboxOptions) {
    this.dir = opts.dir;
    this.now = opts.now ?? (() => Date.now());
    this.publicKeys = opts.publicKeys ?? {};
    this.requireSignature = opts.requireSignature ?? true;
    this.rotation = opts.rotation;
    this.maxPending = opts.maxPending ?? DEFAULTS.maxPending;
    this.maxPendingBytes = opts.maxPendingBytes ?? DEFAULTS.maxPendingBytes;
    this.maxPackageBytes = opts.maxPackageBytes ?? MAX_CLOUD_PACKAGE_BYTES;
    this.dailyUploadLimit = opts.dailyUploadLimit ?? DEFAULTS.dailyUploadLimit;
    this.backoffBaseMs = opts.backoffBaseMs ?? DEFAULTS.backoffBaseMs;
    this.backoffMaxMs = opts.backoffMaxMs ?? DEFAULTS.backoffMaxMs;
  }

  private dirOf(kind: "pending" | "sent" | "quarantine"): string {
    return join(this.dir, kind);
  }

  private ensureDirs(): void {
    for (const kind of ["pending", "sent", "quarantine"] as const) mkdirSync(this.dirOf(kind), { recursive: true });
  }

  private packageFiles(kind: "pending" | "sent" | "quarantine"): string[] {
    const d = this.dirOf(kind);
    if (!existsSync(d)) return [];
    return readdirSync(d)
      .filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json") && !f.endsWith(".reason.json"))
      .sort();
  }

  private validate(pkg: CloudEvolutionPackage): ReturnType<typeof validateCloudPackage> {
    return validateCloudPackage(pkg, {
      now: this.now(),
      publicKeys: this.publicKeys,
      maxBytes: this.maxPackageBytes,
      requireSignature: this.requireSignature,
    });
  }

  /** 入队：先校验再原子写入 pending；同一 packageId 已在 pending/sent 时幂等返回 duplicate。 */
  enqueue(pkg: CloudEvolutionPackage): OutboxEnqueueResult {
    if (!pkg || typeof pkg !== "object" || typeof pkg.packageId !== "string") {
      return { ok: false, code: "bad_id", reason: "包缺少 packageId" };
    }
    const id = pkg.packageId;
    if (!/^pkg-[a-zA-Z0-9_-]{8,72}$/.test(id)) return {ok:false,code:"bad_id",reason:"包 ID 不合法"};
    if (existsSync(join(this.dirOf("sent"), `${id}.json`)) || existsSync(join(this.dirOf("pending"), `${id}.json`))) {
      return { ok: true, packageId: id, duplicate: true };
    }
    if (existsSync(join(this.dirOf("quarantine"), `${id}.json`))) {
      return { ok: false, code: "quarantined", reason: "该包已被拒收隔离，不会重新入队" };
    }
    const checked = this.validate(pkg);
    if (!checked.ok) return { ok: false, code: checked.code, reason: checked.reason };
    const pendingFiles = this.packageFiles("pending");
    if (pendingFiles.length >= this.maxPending) return { ok: false, code: "pending_full", reason: `待传队列已满（${this.maxPending} 个）` };
    const pendingBytes = pendingFiles.reduce((sum, f) => sum + Buffer.byteLength(readFileSync(join(this.dirOf("pending"), f), "utf8"), "utf8"), 0);
    const size = Buffer.byteLength(JSON.stringify(pkg), "utf8");
    if (pendingBytes + size > this.maxPendingBytes) return { ok: false, code: "pending_full", reason: "待传队列总字节数超过上限" };
    try {
      this.ensureDirs();
      writeAtomic(join(this.dirOf("pending"), `${id}.json`), JSON.stringify(pkg));
      return { ok: true, packageId: id, duplicate: false };
    } catch (e) {
      return { ok: false, code: "io_error", reason: e instanceof Error ? e.message : String(e) };
    }
  }

  private readDayState(): DayState {
    const today = dayKey(this.now());
    const state = readJson<DayState>(join(this.dir, "state.json"));
    if (!state || state.day !== today) return { day: today, uploaded: 0 };
    return state;
  }

  private writeDayState(state: DayState): void {
    this.ensureDirs();
    writeAtomic(join(this.dir, "state.json"), JSON.stringify(state));
  }

  /** 只迁移当前安装原先已签名的待发包。完整校验旧包，再签同一摘要，保留原幂等编号。 */
  private validatePending(pkg: CloudEvolutionPackage) {
    const checked = this.validate(pkg);
    const rotation = this.rotation;
    if (checked.ok || checked.code !== "bad_signature" || !rotation ||
        pkg.installation.anonymousId !== rotation.anonymousId || pkg.integrity.signature?.keyId !== rotation.signer.keyId)
      return checked;
    const now = this.now();
    const keyId = rotation.signer.keyId;
    for (const previous of rotation.previousKeys) {
      if (previous.until <= now || !validateCloudPackage(pkg, {
        now, publicKeys: { [keyId]: previous.publicKey }, maxBytes: this.maxPackageBytes, requireSignature: true,
      }).ok) continue;
      pkg.integrity.signature.value = rotation.signer.sign(Buffer.from(pkg.integrity.digest, "utf8"));
      return this.validate(pkg);
    }
    return checked;
  }

  /** 处理 pending 队列：按 packageId 顺序逐个上传；受每日上限与退避约束。 */
  async uploadPending(uploader: CloudUploader, limit = Infinity): Promise<OutboxUploadSummary> {
    const summary: OutboxUploadSummary = { uploaded: 0, duplicate: 0, retryable: 0, rejected: 0, skipped: 0 };
    const files = this.packageFiles("pending");
    if (files.length === 0) return summary;
    const now = this.now();
    let day = this.readDayState();
    let attemptsLeft = limit;
    for (const file of files) {
      if (attemptsLeft <= 0) break;
      const pendingFile = join(this.dirOf("pending"), file);
      const id = file.slice(0, -".json".length);
      const metaFile = join(this.dirOf("pending"), `${id}.meta.json`);
      const pkg = readJson<CloudEvolutionPackage>(pendingFile);
      if (!pkg) {
        this.quarantine(pendingFile, id, "bad_digest", "待传包无法解析");
        summary.rejected++;
        continue;
      }
      const checked = this.validatePending(pkg);
      if (!checked.ok) {
        this.quarantine(pendingFile, id, checked.code, checked.reason);
        summary.rejected++;
        continue;
      }
      const meta = readJson<PendingMeta>(metaFile);
      if (meta?.nextAttemptAt && Date.parse(meta.nextAttemptAt) > now) {
        summary.skipped++;
        continue;
      }
      if (day.uploaded >= this.dailyUploadLimit) {
        summary.skipped++;
        continue;
      }
      attemptsLeft--;
      let response: CloudIngestResponse | null = null;
      try {
        const raw = await uploader.upload(pkg);
        response = isIngestResponse(raw) ? raw : null;
      } catch (e) {
        response = { status: "retryable", reason: e instanceof Error ? e.message : String(e) };
      }
      if (!response) response = { status: "retryable", reason: "上传响应不合法" };

      if (response.status === "accepted" || response.status === "duplicate") {
        this.ensureDirs();
        renameSync(pendingFile, join(this.dirOf("sent"), `${id}.json`));
        if (existsSync(metaFile)) rmSync(metaFile, { force: true });
        const sentMeta: SentMeta = { feedbackId: response.feedbackId, uploadedAt: new Date(now).toISOString(), status: response.status };
        writeAtomic(join(this.dirOf("sent"), `${id}.meta.json`), JSON.stringify(sentMeta));
        day = { day: day.day, uploaded: day.uploaded + 1 };
        this.writeDayState(day);
        if (response.status === "accepted") summary.uploaded++;
        else summary.duplicate++;
      } else if (response.status === "rejected") {
        this.quarantine(pendingFile, id, response.code, response.reason);
        summary.rejected++;
      } else {
        const retryable = response as Extract<CloudIngestResponse, { status: "retryable" }>;
        const attempts = (meta?.attempts ?? 0) + 1;
        const backoff = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** (attempts - 1));
        const retryAfter = typeof retryable.retryAfterSeconds === "number" && retryable.retryAfterSeconds > 0 ? retryable.retryAfterSeconds * 1000 : 0;
        const delay = Math.max(backoff, retryAfter);
        const next: PendingMeta = {
          attempts,
          nextAttemptAt: new Date(now + delay).toISOString(),
          lastError: String(retryable.reason ?? "retryable").slice(0, 200),
          lastAttemptAt: new Date(now).toISOString(),
        };
        writeAtomic(metaFile, JSON.stringify(next));
        summary.retryable++;
      }
    }
    return summary;
  }

  private quarantine(pendingFile: string, id: string, code: string, reason: string): void {
    this.ensureDirs();
    const target = join(this.dirOf("quarantine"), `${id}.json`);
    if (existsSync(pendingFile)) renameSync(pendingFile, target);
    const metaFile = join(this.dirOf("pending"), `${id}.meta.json`);
    if (existsSync(metaFile)) rmSync(metaFile, { force: true });
    const q: QuarantineMeta = { code, reason: reason.slice(0, 300), at: new Date(this.now()).toISOString() };
    writeAtomic(join(this.dirOf("quarantine"), `${id}.reason.json`), JSON.stringify(q));
  }

  status(): OutboxStatus {
    return {
      pending: this.packageFiles("pending").length,
      sent: this.packageFiles("sent").length,
      quarantine: this.packageFiles("quarantine").length,
    };
  }

  /** 某个包被隔离的原因（没有时返回 null）。 */
  quarantineReason(packageId: string): QuarantineMeta | null {
    return readJson<QuarantineMeta>(join(this.dirOf("quarantine"), `${packageId}.reason.json`));
  }

  /** 某个包上传成功后的回执（没有时返回 null）。 */
  sentReceipt(packageId: string): SentMeta | null {
    return readJson<SentMeta>(join(this.dirOf("sent"), `${packageId}.meta.json`));
  }
}
