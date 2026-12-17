import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnalysisResult, FailureCluster } from "../evolution/analyzer.ts";
import type { EvolutionSnapshot } from "../evolution/telemetry.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { deidentifyEvents, stripEvidence, type RedactionHits } from "./deidentify.ts";
import type { ProposalCase } from "./proposal.ts";

/**
 * 进化周期上报包与脱敏 outbox（12-15 计划 Task 6）。
 *
 * - 出站内容只含聚合统计、失败簇与去标识后的用例事件；截图与控件树引用在打包时剥掉；
 * - 包 ID 只用哈希（不含任务标题、账号 ID、app 自由文本），文件名只由包 ID 组成；
 * - 未开启外发时返回 disabled；开启后先写 pending，有上传适配器才上传，成功后原子移到 sent，
 *   失败保留 pending 并记重试次数与错误类别；引擎里不发 HTTP（网络细节留给宿主适配器）。
 */

export interface TelemetryPackage {
  schema: 1;
  packageId: string;
  createdAt: string;
  kind: "evolution_cycle";
  stats: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  cases: ProposalCase[];
  redactions: RedactionHits;
}

export interface TrajectoryReporter {
  enqueueOrUpload(pkg: TelemetryPackage): Promise<"queued" | "uploaded" | "disabled">;
}

export type UploadResult = "uploaded" | "retryable" | "rejected";
export type UploadAdapter = (pkg: TelemetryPackage) => Promise<UploadResult>;

export const MAX_FAILURE_CASES = 5;
export const MAX_SUCCESS_CASES = 3;
const PACKAGE_ID = /^[A-Za-z0-9_-]{8,80}$/;

function emptyHits(): RedactionHits {
  return { phone: 0, id_card: 0, email: 0, order: 0, address: 0, handle: 0, name: 0 };
}

/** 账号 ID 只留不可逆哈希；设备序列号不出现。去标识管道把 *_id 当结构字段跳过，所以出站前要单独处理。 */
function scrubIdentity(events: readonly AnyTrajectoryEvent[]): AnyTrajectoryEvent[] {
  return events.map((e) => {
    const ev = e as unknown as { scope?: { kind?: string; account_id?: string }; device_id?: string | null };
    const scope = ev.scope;
    const nextScope =
      scope && scope.kind === "account" && typeof scope.account_id === "string"
        ? { ...scope, account_id: `acct-${createHash("sha256").update(scope.account_id).digest("hex").slice(0, 12)}` }
        : scope;
    return { ...e, ...(nextScope ? { scope: nextScope } : {}), device_id: null } as unknown as AnyTrajectoryEvent;
  });
}

/** 组装周期上报包：失败样本优先，成功样本按固定上限抽样；每条用例先去标识再剥掉截图/控件树。 */
export function buildTelemetryPackage(input: {
  analysis: AnalysisResult;
  runs: ReadonlyArray<{ runId: string; events: readonly AnyTrajectoryEvent[]; outcome: "success" | "fail" }>;
  createdAt: string;
  names?: readonly string[];
  maxFailure?: number;
  maxSuccess?: number;
}): TelemetryPackage {
  const failures = input.runs.filter((r) => r.outcome === "fail").slice(0, input.maxFailure ?? MAX_FAILURE_CASES);
  const successes = input.runs.filter((r) => r.outcome === "success").slice(0, input.maxSuccess ?? MAX_SUCCESS_CASES);
  const picked = [...failures, ...successes];
  const hits = emptyHits();
  const cases: ProposalCase[] = [];
  for (const run of picked) {
    const cleaned = deidentifyEvents(run.events, { names: input.names ?? [] });
    for (const k of Object.keys(hits) as Array<keyof RedactionHits>) hits[k] += cleaned.report.byCategory[k];
    cases.push({ runId: run.runId, events: stripEvidence(scrubIdentity(cleaned.events)), expected: { outcome: run.outcome } });
  }
  const packageId = `pkg-${createHash("sha256").update(JSON.stringify([input.createdAt, picked.map((r) => r.runId)])).digest("hex").slice(0, 20)}`;
  return {
    schema: 1,
    packageId,
    createdAt: input.createdAt,
    kind: "evolution_cycle",
    stats: input.analysis.snapshot,
    failureClusters: input.analysis.failureClusters,
    cases,
    redactions: hits,
  };
}

export interface FileOutboxReporterOptions {
  dir: string;
  enabled: boolean;
  /** 上传适配器（由宿主注入）；不提供时只写 pending。 */
  upload?: UploadAdapter;
  /** 上传失败最多重试几次（超过仍保留 pending，只记次数）。 */
  maxAttempts?: number;
}

interface RetryMeta {
  attempts: number;
  lastError: string;
  lastAttemptAt: string;
}

function safeId(id: string): string {
  if (!PACKAGE_ID.test(id)) throw new Error(`上报包 ID 不合法：${id}`);
  return id;
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

export class FileOutboxReporter implements TrajectoryReporter {
  private readonly dir: string;
  private readonly enabled: boolean;
  private readonly upload: UploadAdapter | undefined;
  private readonly maxAttempts: number;

  constructor(opts: FileOutboxReporterOptions) {
    this.dir = opts.dir;
    this.enabled = opts.enabled;
    this.upload = opts.upload;
    this.maxAttempts = opts.maxAttempts ?? 5;
  }

  async enqueueOrUpload(pkg: TelemetryPackage): Promise<"queued" | "uploaded" | "disabled"> {
    if (!this.enabled) return "disabled";
    const id = safeId(pkg.packageId);
    const pending = join(this.dir, "pending");
    const sent = join(this.dir, "sent");
    const quarantine = join(this.dir, "quarantine");
    for (const d of [pending, sent, quarantine]) mkdirSync(d, { recursive: true });
    const file = join(pending, `${id}.json`);
    writeAtomic(file, JSON.stringify(pkg));
    if (!this.upload) return "queued";
    let outcome: UploadResult;
    try {
      outcome = await this.upload(pkg);
    } catch (e) {
      outcome = "retryable";
      this.noteFailure(pending, id, e instanceof Error ? e.message : String(e));
      return "queued";
    }
    if (outcome === "uploaded") {
      renameSync(file, join(sent, `${id}.json`));
      return "uploaded";
    }
    if (outcome === "rejected") {
      renameSync(file, join(quarantine, `${id}.json`));
      return "queued";
    }
    this.noteFailure(pending, id, "retryable");
    return "queued";
  }

  private noteFailure(pending: string, id: string, error: string): void {
    const metaFile = join(pending, `${id}.meta.json`);
    let meta: RetryMeta = { attempts: 0, lastError: "", lastAttemptAt: "" };
    if (existsSync(metaFile)) {
      try {
        meta = { ...meta, ...(JSON.parse(readFileSync(metaFile, "utf8")) as Partial<RetryMeta>) };
      } catch {
        // 损坏的元数据从零记
      }
    }
    meta.attempts += 1;
    meta.lastError = error.slice(0, 200);
    meta.lastAttemptAt = new Date().toISOString();
    writeAtomic(metaFile, JSON.stringify(meta));
  }
}
