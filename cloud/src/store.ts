import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BuiltinBundle, CloudEvolutionPackage } from "./protocol.ts";

/**
 * 云端文件存储（P0 本地服务）：全部数据落在数据目录的 JSON 文件里，原子写入。
 * 生产部署应替换为数据库/对象存储；这里先保证幂等、可审计、可重跑。
 */

export interface StoredPackage {
  packageId: string;
  feedbackId: string;
  installationId: string;
  receivedAt: string;
  pkg: CloudEvolutionPackage;
  /** 这次包里有几个样本因 sampleId 已见过而被去重。 */
  duplicateSamples: number;
}

export interface InstallationRecord {
  anonymousId: string;
  day: string;
  uploadsToday: number;
  bytesToday: number;
  totalUploads: number;
  accepted: number;
  rejected: number;
  lastSeenAt: string | null;
}

export interface AuditEntry {
  at: string;
  kind: "ingest" | "duplicate" | "reject" | "rate_limit" | "bundle" | "pull" | "receipt";
  installationId?: string;
  packageId?: string;
  bundleId?: string;
  detail?: Record<string, unknown>;
}

export interface BundleRecord {
  bundleId: string;
  bundle: BuiltinBundle;
  createdAt: string;
}

export interface ReceiptRecord {
  bundleId: string;
  installationId: string;
  status: string;
  reason?: string;
  at: string;
}

export interface ResearchItem {
  id: string;
  clusterKey: string;
  primary: string;
  app: string | null;
  count: number;
  installs: number;
  runIds: string[];
  priority: "high" | "normal";
  rootCause: string;
  suggestion: string;
  proposedKind: "relax_rule" | "training_data" | null;
  confidence: "low" | "medium" | "high";
  createdAt: string;
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

export class CloudStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private readJson<T>(name: string, fallback: T): T {
    const file = this.path(name);
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8")) as T;
  }

  private writeJson(name: string, data: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.path(name), JSON.stringify(data, null, 1));
  }

  packages(): StoredPackage[] {
    return this.readJson<StoredPackage[]>("packages.json", []);
  }

  appendPackage(rec: StoredPackage): void {
    const all = this.packages();
    all.push(rec);
    this.writeJson("packages.json", all);
  }

  installations(): Record<string, InstallationRecord> {
    return this.readJson<Record<string, InstallationRecord>>("installations.json", {});
  }

  installation(id: string): InstallationRecord | null {
    return this.installations()[id] ?? null;
  }

  saveInstallation(rec: InstallationRecord): void {
    const all = this.installations();
    all[rec.anonymousId] = rec;
    this.writeJson("installations.json", all);
  }

  bundles(): BundleRecord[] {
    return this.readJson<BundleRecord[]>("bundles.json", []);
  }

  bundle(bundleId: string): BundleRecord | null {
    return this.bundles().find((b) => b.bundleId === bundleId) ?? null;
  }

  saveBundle(rec: BundleRecord): void {
    const all = this.bundles();
    if (all.some((b) => b.bundleId === rec.bundleId)) return;
    all.push(rec);
    this.writeJson("bundles.json", all);
  }

  research(): ResearchItem[] {
    return this.readJson<ResearchItem[]>("research.json", []);
  }

  saveResearch(items: ResearchItem[]): void {
    this.writeJson("research.json", items);
  }

  latestAggregate(): unknown | null {
    return this.readJson<unknown>("aggregates.json", null);
  }

  saveAggregate(snapshot: unknown): void {
    this.writeJson("aggregates.json", snapshot);
  }

  receipts(): ReceiptRecord[] {
    return this.readJson<ReceiptRecord[]>("receipts.json", []);
  }

  addReceipt(rec: ReceiptRecord): void {
    const all = this.receipts();
    all.push(rec);
    this.writeJson("receipts.json", all);
  }

  audit(entry: AuditEntry): void {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.path("audit.jsonl"), JSON.stringify(entry) + "\n");
  }

  readAudit(): AuditEntry[] {
    const file = this.path("audit.jsonl");
    if (!existsSync(file)) return [];
    const out: AuditEntry[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as AuditEntry);
      } catch {
        // 坏行跳过
      }
    }
    return out;
  }
}
