import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BuiltinBundle, CloudEvolutionPackage } from "./protocol.ts";
import type { Release } from "./release.ts";
import type { Submission } from "../../engine/src/feedback/diagnostic-report.ts";
import type { Evaluation } from "./evaluation.ts";
import { effectKey, type Effect, type Opportunity } from "../../engine/src/feedback/effect.ts";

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
  kind: "diagnostic" | "ingest" | "duplicate" | "reject" | "rate_limit" | "bundle" | "pull" | "receipt" | "release" | "retention" | "register" | "revoke" | "rotate" | "erase";
  installationId?: string;
  packageId?: string;
  bundleId?: string;
  detail?: Record<string, unknown>;
}

export interface BundleRecord {
  routes?: Record<string, { group: string; knowledgeVersion: string | null }>;
  renews?: string;
  successor?: string;
  bundleId: string;
  bundle: BuiltinBundle;
  createdAt: string;
}

export type DiagnosticRecord = Submission & { receivedAt: number; expiresAt: number };

export interface ReceiptRecord {
  arm?: Opportunity["arm"];
  revision?: number;
  effect?: Effect;
  counters?: Usage;
  sinceMs?: number;
  throughMs?: number;
  bundleId: string;
  installationId: string;
  status: string;
  reason?: string;
  at: string;
}

export type Usage = Record<"success" | "failed" | "fallback" | "verified" | "incident" | "costMicros" | "priced" | "decisions" | "durationMs", number>;

export interface ResearchItem {
  regression?: {
    level: "E3" | "E4";
    module: string;
    engine: string;
    client: string;
    version: string | null;
    operation: string | null;
    expected: string;
  };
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


/** 和旧 JSON 服务共用数据目录，首次打开时在一个事务内迁移旧快照。 */
export class CloudStore {
  private readonly db: DatabaseSync;
  private writing = false;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "evolution.sqlite"));
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS records (
        collection TEXT NOT NULL, id TEXT NOT NULL, content TEXT NOT NULL,
        PRIMARY KEY(collection,id)
      );
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, content TEXT NOT NULL);`);
    this.transaction(() => {
      if (this.get("metadata", "migrated")) return;
      const legacy = <T>(name: string, fallback: T): T => {
        const path = join(dir, name + ".json");
        return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : fallback;
      };
      for (const p of legacy<StoredPackage[]>("packages", [])) this.appendPackage(p);
      for (const i of Object.values(legacy<Record<string, InstallationRecord>>("installations", {}))) this.saveInstallation(i);
      for (const b of legacy<BundleRecord[]>("bundles", [])) this.saveBundle(b);
      for (const r of legacy<ReceiptRecord[]>("receipts", [])) this.addReceipt(r);
      this.saveResearch(legacy("research", []));
      this.saveAggregate(legacy("aggregates", null));
      const log = join(dir, "audit.jsonl");
      if (existsSync(log)) {
        for (const line of readFileSync(log, "utf8").split("\n")) {
          if (!line.trim()) continue;
          let row: AuditEntry;
          try { row = JSON.parse(line); } catch { continue; }
          if (row?.at) this.audit(row);
        }
      }
      this.set("metadata", "migrated", true);
    });
  }

  close(): void { this.db.close(); }

  transaction<T>(work: () => T): T {
    if (this.writing) return work();
    this.db.exec("BEGIN IMMEDIATE");
    this.writing = true;
    try {
      const result = work();
      if (result instanceof Promise) throw new Error("事务必须同步执行");
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.writing = false;
    }
  }

  private get<T>(collection: string, id: string): T | null {
    const row = this.db.prepare("SELECT content FROM records WHERE collection=? AND id=?").get(collection, id);
    return row ? JSON.parse(String(row.content)) as T : null;
  }

  private all<T>(collection: string): T[] {
    return this.db.prepare("SELECT content FROM records WHERE collection=? ORDER BY rowid").all(collection)
      .map(row => JSON.parse(String(row.content)) as T);
  }

  private set(collection: string, id: string, data: unknown): void {
    this.db.prepare(`INSERT INTO records VALUES (?,?,?) ON CONFLICT(collection,id)
      DO UPDATE SET content=excluded.content`).run(collection, id, JSON.stringify(data));
  }

  packages(): StoredPackage[] { return this.all("packages"); }
  appendPackage(rec: StoredPackage): void { this.set("packages", rec.packageId, rec); }
  installations(): Record<string, InstallationRecord> {
    return Object.fromEntries(this.all<InstallationRecord>("installations").map(i => [i.anonymousId, i]));
  }
  installation(id: string): InstallationRecord | null { return this.get("installations", id); }
  saveInstallation(rec: InstallationRecord): void { this.set("installations", rec.anonymousId, rec); }
  bundles(): BundleRecord[] { return this.all("bundles"); }
  bundle(id: string): BundleRecord | null { return this.get("bundles", id); }
  saveBundle(rec: BundleRecord): void { this.set("bundles", rec.bundleId, rec); }
  research(): ResearchItem[] { return this.get<ResearchItem[]>("snapshots", "research") ?? []; }
  saveResearch(items: ResearchItem[]): void { this.set("snapshots", "research", items); }
  latestAggregate(): unknown | null { return this.get("snapshots", "aggregate"); }
  saveAggregate(snapshot: unknown): void { this.set("snapshots", "aggregate", snapshot); }
  receipts(): ReceiptRecord[] { return this.all("receipts"); }
  addReceipt(rec: ReceiptRecord): void {
    const suffix = rec.effect ? "/" + effectKey(rec.effect) : rec.revision ? "/" + rec.revision : "";
    this.set("receipts", [rec.bundleId, rec.installationId, rec.status].join("/") + suffix, rec);
  }
  release(id: string): Release | null { return this.get("releases", id); }
  identity(keyId: string): { installationId: string; publicKey: string; revoked: boolean } | null {
    return this.get("identities", keyId);
  }
  saveIdentity(keyId: string, record: { installationId: string; publicKey: string; revoked: boolean }): void {
    this.set("identities", keyId, record);
  }
  saveRelease(record: Release): void { this.set("releases", record.bundleId, record); }
  evaluation(id: string): Evaluation | null { return this.get("evaluations", id); }
  saveEvaluation(report: Evaluation): void { this.set("evaluations", report.reportId, report); }
  releases(): Release[] { return this.all("releases"); }

  diagnostics(now: number, installationId?: string): DiagnosticRecord[] {
    const rows = this.db.prepare(
      "SELECT content FROM records WHERE collection='diagnostics' AND json_extract(content,'$.expiresAt')>? " +
      "AND (? IS NULL OR json_extract(content,'$.installationId')=?) ORDER BY rowid DESC LIMIT 50",
    ).all(now, installationId ?? null, installationId ?? null);
    return rows.map(row => JSON.parse(String(row.content)) as DiagnosticRecord);
  }
  saveDiagnostic(record: DiagnosticRecord) {
    this.set("diagnostics", record.installationId + "/" + record.report.id, record);
  }
  withdrawDiagnostic(installationId: string, id: string, now: number) {
    const key = installationId + "/" + id;
    this.db.prepare("DELETE FROM records WHERE collection='diagnostics' AND id=?").run(key);
    this.set("withdrawnDiagnostics", key, { at:now, installationId });
  }
  diagnosticWithdrawn(installationId: string, id: string) {
    return this.get<{at:number}>("withdrawnDiagnostics", installationId+"/"+id)?.at ?? 0;
  }
  pruneDiagnostics(now: number) {
    this.db.prepare("DELETE FROM records WHERE collection='diagnostics' AND json_extract(content,'$.expiresAt')<=?").run(now);
    this.db.prepare("DELETE FROM records WHERE collection='withdrawnDiagnostics' AND json_extract(content,'$.at')<=?").run(now-1_200_000);
  }

  erasedThrough(installationId: string): number { return this.get<number>("erased", installationId) ?? 0; }

  eraseFeedback(installationId: string, through: number) {
    this.db.prepare("DELETE FROM records WHERE collection IN ('diagnostics','withdrawnDiagnostics') AND json_extract(content,'$.installationId')=?").run(installationId);
    const packages = this.db.prepare("DELETE FROM records WHERE collection='packages' AND json_extract(content,'$.installationId')=?")
      .run(installationId).changes;
    const receipts = this.db.prepare("DELETE FROM records WHERE collection='receipts' AND json_extract(content,'$.installationId')=?")
      .run(installationId).changes;
    this.db.prepare("DELETE FROM records WHERE collection='installations' AND id=?").run(installationId);
    this.db.prepare("DELETE FROM audit WHERE json_extract(content,'$.installationId')=?").run(installationId);
    for (const r of this.releases()) {
      if (!r.baseline?.[installationId]) continue;
      delete r.baseline[installationId];
      if (r.baselineSince) delete r.baselineSince[installationId];
      this.saveRelease(r);
    }
    this.set("erased", installationId, through);
    return { packages: Number(packages), receipts: Number(receipts) };
  }

  prune(cutoff: string): void {
    for (const [collection, field] of [["packages", "receivedAt"], ["receipts", "at"], ["installations", "lastSeenAt"]]) {
      this.db.prepare("DELETE FROM records WHERE collection=? AND json_extract(content,?) < ?")
        .run(collection!, "$." + field, cutoff);
    }
    this.db.prepare("DELETE FROM audit WHERE at < ?").run(cutoff);
    const live = new Set(this.receipts().filter(r=>r.status === "usage").map(r=>r.bundleId + "/" + r.installationId));
    for (const release of this.releases()) {
      if (!release.baseline) continue;
      let changed = false;
      for (const id of Object.keys(release.baseline)) {
        if (live.has(release.bundleId + "/" + id)) continue;
        delete release.baseline[id];
        if (release.baselineSince) delete release.baselineSince[id];
        changed = true;
      }
      if (changed) this.saveRelease(release);
    }
  }

  audit(entry: AuditEntry): void {
    this.db.prepare("INSERT INTO audit(at,content) VALUES (?,?)").run(entry.at, JSON.stringify(entry));
  }

  readAudit(): AuditEntry[] {
    return this.db.prepare("SELECT content FROM audit ORDER BY seq").all().map(row => JSON.parse(String(row.content)));
  }
}
