import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { readSnapshot, withSnapshot } from "../shared/persistence.ts";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * 记忆存储（P2，对照 Hermes 的 MEMORY.md / USER.md）：按分区保存的长期条目。
 *
 * - 两个存储：`memory`（环境/操作经验：app 的坑、有效的做法）与 `user`（用户是谁：偏好、风格、长期要求）。
 * - 字符上限按条目文字长度合计（默认 memory 2200 / user 1375，与 Hermes 默认一致）。
 * - 写入走原子批处理：add / patch / remove 一起在最终结果上检查上限，失败整批不落盘。
 * - `old_text` 匹配：整条精确优先，其次字节子串，再折叠引号/破折号/空白后的子串；有歧义或零命中报错。
 * - 持久化：`memory.json` 快照（原子写）+ `ledger.jsonl` 追加审计。
 */

export type MemoryTarget = "memory" | "user";
export const MEMORY_TARGETS: readonly MemoryTarget[] = ["memory", "user"];

export interface MemoryEntry {
  id: string;
  target: MemoryTarget;
  text: string;
  /** 与某个 app 绑定的经验写包名；通用偏好为 null。 */
  app: string | null;
  pinned: boolean;
  sourceRunId: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  useCount: number;
}

export type MemoryOp =
  | { action: "add"; text: string; app?: string | null; pinned?: boolean }
  | { action: "patch"; old_text: string; text: string }
  | { action: "remove"; old_text: string };

export interface MemoryLimits {
  memoryChars: number;
  userChars: number;
  maxEntryChars: number;
  maxEntries: number;
}

export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  memoryChars: 2200,
  userChars: 1375,
  maxEntryChars: 500,
  maxEntries: 200,
};

/** 一次批处理最多几个操作（防模型一次吐几十条）。 */
export const MAX_MEMORY_OPS = 8;

export interface MemoryApplyResult {
  ok: boolean;
  error?: string;
  /** 该目标在本次操作后的条目（成功时有）。 */
  entries?: MemoryEntry[];
  /** 实际生效的条数变化（重复 add 不计）。 */
  changed: number;
}

interface Snapshot {
  version: 1;
  entries: MemoryEntry[];
}

const FENCE = /<\s*\/?\s*memory-context\s*>/i;

/** 统一空白：条目是单行文本；空串不合法。 */
export function normalizeEntryText(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 折叠排版差异：引号、破折号、空白（模型重新转述旧条目时常见）。 */
export function foldForMatch(text: string): string {
  return text
    .replace(/["`‘’‚‛“”„‟]/g, "'")
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function validateText(text: string, limits: MemoryLimits): string | null {
  if (!text) return "条目内容为空";
  if (text.length > limits.maxEntryChars) return `单条超过 ${limits.maxEntryChars} 字`;
  if (FENCE.test(text)) return "条目不能包含记忆围栏标记";
  return null;
}

/** 定位 old_text 指向的条目；返回下标或错误说明。 */
function locate(entries: readonly MemoryEntry[], oldText: string): number | string {
  const needle = normalizeEntryText(oldText);
  if (!needle) return "old_text 为空";
  const exactEntry = entries.findIndex((e) => e.text === needle);
  if (exactEntry >= 0) return exactEntry;
  const exact = entries.map((e, i) => (e.text.includes(needle) ? i : -1)).filter((i) => i >= 0);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return `old_text 命中 ${exact.length} 条记忆，请写得更具体`;
  const folded = entries.map((e, i) => (foldForMatch(e.text).includes(foldForMatch(needle)) ? i : -1)).filter((i) => i >= 0);
  if (folded.length === 1) return folded[0]!;
  if (folded.length > 1) return `old_text 命中 ${folded.length} 条记忆，请写得更具体`;
  return "没有找到匹配的记忆条目";
}

export class MemoryStore {
  private readonly dir: string;
  private readonly limits: MemoryLimits;
  private entries: MemoryEntry[];

  private constructor(dir: string, limits: MemoryLimits, entries: MemoryEntry[]) {
    this.dir = dir;
    this.limits = limits;
    this.entries = entries;
  }

  static open(dir: string, opts: { limits?: Partial<MemoryLimits> } = {}): MemoryStore {
    const limits = { ...DEFAULT_MEMORY_LIMITS, ...(opts.limits ?? {}) };
    return readSnapshot(dir, () => new MemoryStore(dir, limits, MemoryStore.load(dir)));
  }

  private static load(dir: string): MemoryEntry[] {
    let entries: MemoryEntry[] = [];
    const file = join(dir, "memory.json");
    if (existsSync(file)) {
      try {
        const snap = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
        if (Array.isArray(snap.entries)) entries = snap.entries.filter((e) => e && typeof e.text === "string");
      } catch {
        entries = [];
      }
    }
    return entries;
  }

  list(target?: MemoryTarget): MemoryEntry[] {
    return (target ? this.entries.filter((e) => e.target === target) : this.entries).map((e) => ({ ...e }));
  }

  charCount(target: MemoryTarget): number {
    return this.entries.filter((e) => e.target === target).reduce((n, e) => n + e.text.length, 0);
  }

  charLimit(target: MemoryTarget): number {
    return target === "user" ? this.limits.userChars : this.limits.memoryChars;
  }

  /** 原子批处理：全部操作在副本上执行，最终结果通过上限检查才提交；否则整批不生效。 */
  apply(
    target: MemoryTarget,
    ops: readonly MemoryOp[],
    ctx: { now: number; runId?: string | null },
  ): MemoryApplyResult {
    const result = withSnapshot(this.dir, writes => {
      this.entries = MemoryStore.load(this.dir);
      const applied = this.applyBatch(target, ops, ctx);
      if (applied.ok && applied.changed) this.save(writes);
      return applied;
    });
    if (result.ok && ops.length) this.appendLedger(target, ops, ctx);
    return result;
  }

  private applyBatch(target: MemoryTarget, ops: readonly MemoryOp[], ctx: {now:number;runId?:string|null}): MemoryApplyResult {
    const current = this.list(target);
    if (!Array.isArray(ops) || ops.length === 0) return { ok: true, entries: current, changed: 0 };
    if (ops.length > MAX_MEMORY_OPS) return { ok: false, error: `一次最多 ${MAX_MEMORY_OPS} 个操作`, changed: 0 };
    const working = this.list(target);
    let changed = 0;
    for (const op of ops) {
      const r = applyOne(working, target, op, ctx, this.limits);
      if (typeof r === "string") return { ok: false, error: r, changed: 0 };
      changed += r;
    }
    const chars = working.reduce((n, e) => n + e.text.length, 0);
    const limit = this.charLimit(target);
    if (chars > limit) {
      return { ok: false, error: `超过 ${target} 字符上限 ${limit}（操作后 ${chars}）；请先删掉或缩短旧条目`, changed: 0 };
    }
    if (working.length > this.limits.maxEntries) {
      return { ok: false, error: `超过条目数上限 ${this.limits.maxEntries}`, changed: 0 };
    }
    const others = this.list().filter((e) => e.target !== target);
    this.entries = [...others, ...working];
    return { ok: true, entries: working.map((e) => ({ ...e })), changed };
  }

  /** 记录一次召回使用：更新使用次数与最后一次被用到的时间（尽力而为，写盘失败不影响调用方）。 */
  markUsed(ids: readonly string[], now: number): void {
    if (ids.length === 0) return;
    const set = new Set(ids);
    try {
      withSnapshot(this.dir, writes => {
        this.entries = MemoryStore.load(this.dir);
        const used = this.entries.filter(e => set.has(e.id));
        for (const e of used) {
          e.useCount += 1;
          e.lastUsedAt = now;
        }
        if (used.length) this.save(writes);
      });
    } catch {
      // 使用统计不是关键路径
    }
  }

  private save(writes: Map<string,string>): void {
    writes.set("memory.json", JSON.stringify({ version: 1, entries: this.entries } satisfies Snapshot, null, 2));
  }

  private appendLedger(target: MemoryTarget, ops: readonly MemoryOp[], ctx: { now: number; runId?: string | null }): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(
        join(this.dir, "ledger.jsonl"),
        `${JSON.stringify({ at: ctx.now, runId: ctx.runId ?? null, target, ops })}\n`,
      );
    } catch {
      // 审计日志尽力而为
    }
  }
}

/** 执行单个操作：返回条数变化，或错误说明。 */
function applyOne(
  working: MemoryEntry[],
  target: MemoryTarget,
  op: MemoryOp,
  ctx: { now: number; runId?: string | null },
  limits: MemoryLimits,
): number | string {
  if (!op || typeof op !== "object") return "操作必须是对象";
  if (op.action === "add") {
    const text = normalizeEntryText(op.text);
    const err = validateText(text, limits);
    if (err) return err;
    if (working.some((e) => foldForMatch(e.text) === foldForMatch(text))) return 0; // 重复添加是幂等的
    working.push({
      id: randomUUID().slice(0, 8),
      target,
      text,
      app: typeof op.app === "string" && op.app.trim() ? op.app.trim() : null,
      pinned: op.pinned === true,
      sourceRunId: ctx.runId ?? null,
      createdAt: ctx.now,
      lastUsedAt: null,
      useCount: 0,
    });
    return 1;
  }
  if (op.action === "patch") {
    const text = normalizeEntryText(op.text);
    const err = validateText(text, limits);
    if (err) return err;
    const at = locate(working, op.old_text);
    if (typeof at === "string") return at;
    const entry = working[at]!;
    const oldText = normalizeEntryText(op.old_text);
    if (entry.text.includes(oldText)) {
      const first = entry.text.indexOf(oldText);
      if (entry.text.indexOf(oldText, first + 1) !== -1) return "old_text 在条目里出现多次，请写得更具体";
      entry.text = entry.text.slice(0, first) + text + entry.text.slice(first + oldText.length);
    } else {
      // 折叠匹配上了（引号/空白差异）：整条改写
      entry.text = text;
    }
    return 0;
  }
  if (op.action === "remove") {
    const at = locate(working, op.old_text);
    if (typeof at === "string") return at;
    working.splice(at, 1);
    return 1;
  }
  return `未知操作 ${String((op as { action?: unknown }).action)}`;
}
