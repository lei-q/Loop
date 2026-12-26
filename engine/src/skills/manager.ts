import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  MAX_FILE_CHARS,
  isValidSkillId,
  isValidSupportPath,
  normalizeSkillContent,
  serializeSkillContent,
  validateSkillContent,
  type SkillContent,
} from "./content.ts";
import { contentVersion } from "./skill-port.ts";

/**
 * 技能管理（P3，对照 Hermes 的 skill_manage / skill_usage / skill_ledger / curator）。
 *
 * 目录布局（`<root>` 一般是 `<dataDir>/skills`）：
 * ```
 * <root>/skills/<id>/skill.json    技能记录（内容、版本、来源、置顶）
 * <root>/skills/<id>/files/…       支持文件（references/… 或 templates/…）
 * <root>/.usage.json               使用统计与生命周期状态（侧车，不进技能内容）
 * <root>/.ledger.jsonl             每次变更的审计账本（前/后快照的 blob 哈希）
 * <root>/.blobs/<hash>.json        按内容寻址的快照（记录 + 文件 + 使用统计）
 * <root>/.archive/<id>-<时间戳>/   归档的技能目录（可恢复，不删除）
 * ```
 *
 * 批处理是原子的：全部操作先在内存副本上执行，任何一步失败整批不生效。
 * 删除只允许维护方做；自动维护（agent / curator）只能归档。
 */

export type SkillActor = "agent" | "curator" | "user" | "maintainer";
export type SkillState = "candidate" | "active" | "stale" | "archived";

export interface SkillDependency {
  playbookId: string;
  version: string;
  /** 前缀至少引用两条独立任务模板，同版原样固化时只引用源流程。 */
  sources: string[];
}

export interface SkillRecord {
  dependency?: SkillDependency;
  id: string;
  content: SkillContent;
  version: string;
  createdAt: number;
  updatedAt: number;
  createdBy: SkillActor;
  pinned: boolean;
}

export interface SkillUsage {
  verifiedEnvironment?: import("../shared/page-features.ts").VerifiedEnvironment;
  verifiedApp?: string;
  verifiedVersion?: string;
  trialFailures?: number;
  lastTrialAt?: number;
  useCount: number;
  lastUsedAt: number | null;
  success: number;
  fail: number;
  lastOutcomeAt: number | null;
  recentRuns?: string[];
  state: SkillState;
}

export interface SkillView extends SkillRecord {
  usage: SkillUsage;
}

export type SkillOp =
  | { op: "create"; id: string; content: SkillContent; pinned?: boolean; dependency?: SkillDependency }
  | { op: "patch"; id: string; old_text: string; new_text: string }
  | { op: "edit"; id: string; content: SkillContent }
  | { op: "pin"; id: string; pinned: boolean }
  | { op: "archive"; id: string }
  | { op: "delete"; id: string }
  | { op: "write_file"; id: string; path: string; content: string }
  | { op: "remove_file"; id: string; path: string };

export interface SkillApplyResult {
  ok: boolean;
  error?: string;
  changed: number;
  /** 本次成功操作对应的账本序号（按 ops 顺序）。 */
  seqs?: number[];
  /** create 产出的版本。 */
  version?: string;
}

export interface Snapshot {
  record: SkillRecord;
  files: Record<string, string>;
  usage: SkillUsage;
}

export interface LedgerEntry {
  seq: number;
  at: number;
  actor: SkillActor;
  op: string;
  id: string;
  /** 操作前该技能的快照 blob（没有 = 之前不存在）。 */
  before: string | null;
  /** 操作后该技能的快照 blob（没有 = 之后不存在）。 */
  after: string | null;
}

export interface LifecycleOptions {
  staleAfterDays?: number;
  archiveAfterDays?: number;
}

export interface LifecycleTransition {
  id: string;
  from: SkillState;
  to: "stale" | "archived";
  reason: "stale" | "no_activity";
}

export const DEFAULT_STALE_AFTER_DAYS = 14;
export const DEFAULT_ARCHIVE_AFTER_DAYS = 30;
const DAY = 86_400_000;

class SkillOpError extends Error {}

interface UsageFile {
  version: 1;
  skills: Record<string, SkillUsage>;
}

function freshUsage(state: SkillState): SkillUsage {
  return { useCount: 0, lastUsedAt: null, success: 0, fail: 0, lastOutcomeAt: null, state };
}

function initialState(actor: SkillActor): SkillState {
  return actor === "agent" || actor === "curator" ? "candidate" : "active";
}

function countOccurrences(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** 纯函数：算出到 `now` 该做的生命周期流转，不落盘。只处理系统自己维护的技能（agent/curator）。 */
export function planLifecycle(
  records: readonly SkillRecord[],
  usage: ReadonlyMap<string, SkillUsage>,
  now: number,
  opts: LifecycleOptions = {},
): LifecycleTransition[] {
  const staleDays = opts.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
  const archiveDays = opts.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS;
  const staleCutoff = now - staleDays * DAY;
  const archiveCutoff = now - archiveDays * DAY;
  const out: LifecycleTransition[] = [];
  for (const r of records) {
    if (r.pinned) continue;
    if (r.createdBy !== "agent" && r.createdBy !== "curator") continue;
    const u = usage.get(r.id) ?? freshUsage("active");
    if (u.state === "archived") continue;
    const anchor = u.lastUsedAt ?? r.createdAt;
    // 从未用过的技能：stale 期限之前不动（没用过是缺证据，不是陈旧）
    if (u.useCount === 0 && anchor > staleCutoff) continue;
    if (anchor <= archiveCutoff) out.push({ id: r.id, from: u.state, to: "archived", reason: "no_activity" });
    else if (anchor <= staleCutoff && u.state === "active") out.push({ id: r.id, from: u.state, to: "stale", reason: "stale" });
  }
  return out;
}

export class SkillManager {
  private readonly root: string;
  private records: Map<string, SkillRecord>;
  private usage: Record<string, SkillUsage>;

  private constructor(root: string, records: Map<string, SkillRecord>, usage: Record<string, SkillUsage>) {
    this.root = root;
    this.records = records;
    this.usage = usage;
  }

  static open(root: string): SkillManager {
    const records = new Map<string, SkillRecord>();
    const skillsDir = join(root, "skills");
    if (existsSync(skillsDir)) {
      for (const name of readdirSync(skillsDir)) {
        const file = join(skillsDir, name, "skill.json");
        if (!existsSync(file)) continue;
        try {
          const raw = JSON.parse(readFileSync(file, "utf8")) as SkillRecord;
          if (!raw || typeof raw.id !== "string") continue;
          records.set(raw.id, {
            id: raw.id,
            content: raw.content,
            version: raw.version,
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
            createdBy: raw.createdBy,
            pinned: raw.pinned === true,
            ...(raw.dependency ? { dependency: raw.dependency } : {}),
          });
        } catch {
          // 损坏的技能目录跳过
        }
      }
    }
    let usage: Record<string, SkillUsage> = {};
    const usageFile = join(root, ".usage.json");
    if (existsSync(usageFile)) {
      try {
        usage = (JSON.parse(readFileSync(usageFile, "utf8")) as UsageFile).skills ?? {};
      } catch {
        usage = {};
      }
    }
    for (const [id, r] of records) {
      if (!usage[id]) usage[id] = freshUsage(initialState(r.createdBy));
    }
    return new SkillManager(root, records, usage);
  }

  list(): SkillView[] {
    return [...this.records.values()]
      .map((r) => ({ ...r, usage: { ...(this.usage[r.id] ?? freshUsage("active")) } }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): SkillRecord | null {
    const r = this.records.get(id);
    return r ? structuredClone(r) : null;
  }

  usageOf(id: string): SkillUsage | null {
    const u = this.usage[id];
    return u ? { ...u } : null;
  }

  /** 原子批处理：全部操作先在副本上执行，任何一步失败整批不生效。 */
  apply(ops: readonly SkillOp[], ctx: { now: number; actor?: SkillActor }): SkillApplyResult {
    if (!Array.isArray(ops) || ops.length === 0) return { ok: true, changed: 0, seqs: [] };
    if (ops.length > 20) return { ok: false, error: "一次最多 20 个技能操作", changed: 0 };
    const actor = ctx.actor ?? "agent";
    const now = ctx.now;
    const working = new Map<string, SkillRecord>();
    for (const [k, v] of this.records) working.set(k, structuredClone(v));
    const usage: Record<string, SkillUsage> = structuredClone(this.usage);
    const filesDraft = new Map<string, Record<string, string>>();
    const beforeSnap = new Map<string, Snapshot | null>();
    const removed = new Map<string, "archive" | "delete">();
    let changed = 0;
    let version: string | undefined;
    let seqCounter: number;

    const usageFor = (id: string, rec: SkillRecord): SkillUsage => {
      let u = usage[id];
      if (!u) {
        u = freshUsage(initialState(rec.createdBy));
        usage[id] = u;
      }
      return u;
    };
    const filesOf = (id: string): Record<string, string> => {
      let f = filesDraft.get(id);
      if (!f) {
        f = this.readFiles(id);
        filesDraft.set(id, f);
      }
      return f;
    };
    const touch = (id: string): SkillRecord => {
      const rec = working.get(id);
      if (!rec) throw new SkillOpError(`没有这个技能：${id}`);
      if (!beforeSnap.has(id)) beforeSnap.set(id, this.snapshotOf(id));
      return rec;
    };
    const validate = (c: SkillContent): void => {
      const err = validateSkillContent(c);
      if (err) throw new SkillOpError(err);
    };

    try {
      for (const op of ops) {
        switch (op.op) {
          case "create": {
            if (!isValidSkillId(op.id)) throw new SkillOpError(`技能 id 不合法：${op.id}（小写字母开头，形如 xhs.search）`);
            if (working.has(op.id)) throw new SkillOpError(`技能已存在：${op.id}`);
            const content = normalizeSkillContent(op.content);
            validate(content);
            beforeSnap.set(op.id, null);
            const rec: SkillRecord = {
              id: op.id,
              content,
              version: contentVersion(serializeSkillContent(content)),
              createdAt: now,
              updatedAt: now,
              createdBy: actor,
              pinned: op.pinned === true,
              ...(op.dependency ? { dependency: structuredClone(op.dependency) } : {}),
            };
            working.set(op.id, rec);
            usage[op.id] = freshUsage(initialState(actor));
            filesDraft.set(op.id, {});
            version = rec.version;
            changed++;
            break;
          }
          case "patch": {
            const rec = touch(op.id);
            const oldText = typeof op.old_text === "string" ? op.old_text : "";
            const newText = typeof op.new_text === "string" ? op.new_text : "";
            if (!oldText) throw new SkillOpError("patch 需要 old_text");
            const n = countOccurrences(rec.content.notes, oldText);
            if (n === 0) throw new SkillOpError("old_text 在技能正文里没有出现");
            if (n > 1) throw new SkillOpError(`old_text 在技能正文里出现 ${n} 次，请写得更具体`);
            const content: SkillContent = { ...rec.content, notes: rec.content.notes.replace(oldText, () => newText) };
            validate(content);
            rec.content = content;
            rec.version = contentVersion(serializeSkillContent(content));
            rec.updatedAt = now;
            changed++;
            break;
          }
          case "edit": {
            const rec = touch(op.id);
            const content = normalizeSkillContent(op.content);
            validate(content);
            rec.content = content;
            rec.version = contentVersion(serializeSkillContent(content));
            rec.updatedAt = now;
            changed++;
            break;
          }
          case "pin": {
            const rec = touch(op.id);
            rec.pinned = op.pinned === true;
            rec.updatedAt = now;
            changed++;
            break;
          }
          case "archive": {
            const rec = touch(op.id);
            if (rec.pinned) throw new SkillOpError("置顶技能不能自动归档（先取消置顶）");
            working.delete(op.id);
            usageFor(op.id, rec).state = "archived";
            filesOf(op.id);
            removed.set(op.id, "archive");
            changed++;
            break;
          }
          case "delete": {
            if (actor !== "maintainer") throw new SkillOpError("只有维护方可以删除技能；自动维护只能归档");
            touch(op.id);
            working.delete(op.id);
            delete usage[op.id];
            filesDraft.delete(op.id);
            removed.set(op.id, "delete");
            changed++;
            break;
          }
          case "write_file":
          case "remove_file": {
            touch(op.id);
            if (!isValidSupportPath(op.path)) throw new SkillOpError("支持文件路径只能是 references/… 或 templates/… 下的普通文件名");
            const files = filesOf(op.id);
            if (op.op === "write_file") {
              if (typeof op.content !== "string" || op.content.length > MAX_FILE_CHARS) {
                throw new SkillOpError(`支持文件内容不能超过 ${MAX_FILE_CHARS} 字`);
              }
              files[op.path] = op.content;
              changed++;
            } else {
              if (!(op.path in files)) throw new SkillOpError(`技能 ${op.id} 没有文件 ${op.path}`);
              delete files[op.path];
              changed++;
            }
            break;
          }
          default:
            throw new SkillOpError(`未知操作 ${String((op as { op?: unknown }).op)}`);
        }
      }
    } catch (e) {
      if (e instanceof SkillOpError) return { ok: false, error: e.message, changed: 0 };
      throw e;
    }

    // 提交：算前后快照 blob、写盘、写账本
    seqCounter = this.nextSeq();
    const seqs: number[] = [];
    const ledger: LedgerEntry[] = [];
    const afterBlobs = new Map<string, string | null>();
    for (const id of beforeSnap.keys()) {
      const rec = working.get(id) ?? null;
      const afterHash =
        rec && usage[id]
          ? this.writeBlob({ record: rec, files: filesDraft.get(id) ?? this.readFiles(id), usage: usage[id]! })
          : null;
      afterBlobs.set(id, afterHash);
    }
    for (const op of ops) {
      const id = "id" in op ? op.id : "";
      const before = beforeSnap.get(id) ?? null;
      const beforeHash = before ? this.writeBlob(before) : null;
      seqs.push(seqCounter);
      ledger.push({ seq: seqCounter++, at: now, actor, op: op.op, id, before: beforeHash, after: afterBlobs.get(id) ?? null });
    }
    for (const [id] of beforeSnap) {
      const rec = working.get(id);
      const dir = this.dirOf(id);
      if (rec) {
        mkdirSync(dir, { recursive: true });
        writeAtomic(join(dir, "skill.json"), JSON.stringify({ ...rec, content: rec.content } satisfies SkillRecord));
        this.writeFiles(id, filesDraft.get(id) ?? this.readFiles(id));
      } else if (removed.get(id) === "archive") {
        if (existsSync(dir)) {
          const archiveDir = join(this.root, ".archive");
          mkdirSync(archiveDir, { recursive: true });
          renameSync(dir, join(archiveDir, `${id}-${now}-${seqCounter}`));
        }
      } else if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    this.records = working;
    this.usage = usage;
    this.persistUsage();
    this.appendLedger(ledger);
    return { ok: true, changed, seqs, ...(version ? { version } : {}) };
  }

  /** 记一次使用结果：更新统计；成功让候选/陈旧技能回到生效（active）。 */
  recordOutcome(id: string, outcome: { ok: boolean; at: number; runId?: string | null; trialVersion?: string; appVersion?: string; environment?: SkillUsage["verifiedEnvironment"] }): { ok: boolean; state?: SkillState; error?: string } {
    const rec = this.records.get(id);
    if (!rec) return { ok: false, error: `没有这个技能：${id}` };
    const u = this.usage[id] ?? freshUsage(initialState(rec.createdBy));
    if (outcome.trialVersion && (rec.version !== outcome.trialVersion || u.state === "archived")) {
      return { ok: false, error: "复验期间技能版本或状态已变更" };
    }
    if (outcome.runId) {
      const key = rec.version + ":" + outcome.runId;
      if (u.recentRuns?.includes(key)) return { ok: true, state: u.state };
      u.recentRuns = [...(u.recentRuns ?? []).slice(-127), key];
    }
    u.useCount += 1;
    u.lastUsedAt = outcome.at;
    u.lastOutcomeAt = outcome.at;
    if (outcome.trialVersion) {
      u.lastTrialAt = outcome.at;
      u.trialFailures = outcome.ok ? 0 : (u.trialFailures ?? 0) + 1;
      u.verifiedVersion = outcome.ok ? outcome.trialVersion : undefined;
      u.verifiedApp = outcome.ok ? outcome.appVersion : undefined;
      u.verifiedEnvironment = outcome.ok ? outcome.environment : undefined;
      if (!outcome.ok) u.state = "candidate";
    } else if (!outcome.ok && u.verifiedVersion === rec.version) {
      u.verifiedVersion = undefined;
      u.verifiedEnvironment = undefined;
      u.state = "candidate";
    }
    if (outcome.ok) {
      u.success += 1;
      if (u.state === "candidate" || u.state === "stale") u.state = "active";
    } else {
      u.fail += 1;
    }
    this.usage[id] = u;
    this.persistUsage();
    return { ok: true, state: u.state };
  }

  /** 生命周期流转：dryRun 只返回计划不落盘；否则归档/标记陈旧。 */
  lifecycle(now: number, opts: LifecycleOptions = {}, dryRun = false): LifecycleTransition[] {
    const plan = planLifecycle(
      [...this.records.values()],
      new Map(Object.entries(this.usage)),
      now,
      opts,
    );
    if (dryRun) return plan;
    let usageChanged = false;
    for (const t of plan) {
      if (t.to === "archived") {
        const r = this.apply([{ op: "archive", id: t.id }], { now, actor: "curator" });
        if (r.ok) continue;
      } else {
        const u = this.usage[t.id];
        if (u) {
          u.state = "stale";
          usageChanged = true;
        }
      }
    }
    if (usageChanged) this.persistUsage();
    return plan;
  }

  /** 回滚到某条账本记录之前的快照（before 为 null 表示撤销那次 create）。 */
  rollback(seq: number, ctx: { now: number }): { ok: boolean; error?: string; id?: string } {
    const entry = this.readLedger().find((e) => e.seq === seq);
    if (!entry) return { ok: false, error: `账本里没有序号 ${seq}` };
    const dir = this.dirOf(entry.id);
    if (entry.before === null) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      this.records.delete(entry.id);
      delete this.usage[entry.id];
      this.persistUsage();
      return { ok: true, id: entry.id };
    }
    const snap = this.readBlob(entry.before);
    if (!snap) return { ok: false, error: `找不到快照 ${entry.before}` };
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, "skill.json"), JSON.stringify({ ...snap.record, content: snap.record.content } satisfies SkillRecord));
    this.writeFiles(entry.id, snap.files);
    this.records.set(entry.id, snap.record);
    this.usage[entry.id] = snap.usage;
    this.persistUsage();
    return { ok: true, id: entry.id };
  }

  private dirOf(id: string): string {
    return join(this.root, "skills", id);
  }

  private snapshotOf(id: string): Snapshot | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    return {
      record: structuredClone(rec),
      files: this.readFiles(id),
      usage: structuredClone(this.usage[id] ?? freshUsage("active")),
    };
  }

  private readFiles(id: string): Record<string, string> {
    const base = join(this.dirOf(id), "files");
    const out: Record<string, string> = {};
    if (!existsSync(base)) return out;
    const walk = (dir: string, prefix: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(join(dir, ent.name), rel);
        else if (ent.isFile()) out[rel] = readFileSync(join(dir, ent.name), "utf8");
      }
    };
    walk(base, "");
    return out;
  }

  private writeFiles(id: string, files: Record<string, string>): void {
    const base = join(this.dirOf(id), "files");
    rmSync(base, { recursive: true, force: true });
    for (const [rel, content] of Object.entries(files)) {
      if (!isValidSupportPath(rel)) continue;
      const path = join(base, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }
  }

  private persistUsage(): void {
    mkdirSync(this.root, { recursive: true });
    const data: UsageFile = { version: 1, skills: this.usage };
    writeAtomic(join(this.root, ".usage.json"), JSON.stringify(data, null, 2));
  }

  private writeBlob(snap: Snapshot): string {
    const json = JSON.stringify(snap);
    const hash = createHash("sha256").update(json).digest("hex").slice(0, 32);
    const dir = join(this.root, ".blobs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${hash}.json`);
    if (!existsSync(file)) writeAtomic(file, json);
    return hash;
  }

  private readBlob(hash: string): Snapshot | null {
    const file = join(this.root, ".blobs", `${hash}.json`);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Snapshot;
    } catch {
      return null;
    }
  }

  private nextSeq(): number {
    return this.readLedger().length + 1;
  }

  private readLedger(): LedgerEntry[] {
    const file = join(this.root, ".ledger.jsonl");
    if (!existsSync(file)) return [];
    const out: LedgerEntry[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as LedgerEntry);
      } catch {
        // 坏行跳过
      }
    }
    return out;
  }

  private appendLedger(entries: readonly LedgerEntry[]): void {
    if (entries.length === 0) return;
    mkdirSync(this.root, { recursive: true });
    appendFileSync(join(this.root, ".ledger.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
}
