import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 历史索引（P2，对照 Hermes 的 session_search）：本分区历次用户任务的摘要记录，按词项检索。
 * 不调模型，只返回实际记录；用于运行开始时的“最近做过什么”召回。
 * 存储：`history.jsonl` 追加写，同 runId 以最后一条为准；保留最近 MAX_RECORDS 条。
 */

export interface RunRecord {
  runId: string;
  at: number;
  app: string;
  taskText: string;
  outcome: string;
  summary: string;
}

export const MAX_RECORDS = 500;
const MAX_TASK_CHARS = 200;
const MAX_SUMMARY_CHARS = 300;

export function clipText(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 分词语料：拉丁词取 2 字以上；中文按双字切分（单字段保留单字）。
 * 不用外部分词库；两条中文任务描述有共同双字就有重叠分。
 */
export function terms(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const w of lower.match(/[a-z0-9]{2,}/g) ?? []) out.add(w);
  const cjk = lower.replace(/[^一-鿿]+/g, " ").trim();
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue;
    if (seg.length === 1) out.add(seg);
    for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2));
  }
  return out;
}

export class HistoryIndex {
  private readonly dir: string;
  private readonly file: string;
  private records: RunRecord[];

  private constructor(dir: string, records: RunRecord[]) {
    this.dir = dir;
    this.file = join(dir, "history.jsonl");
    this.records = records;
  }

  static open(dir: string): HistoryIndex {
    const file = join(dir, "history.jsonl");
    const byRun = new Map<string, RunRecord>();
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as RunRecord;
          if (r && typeof r.runId === "string" && typeof r.taskText === "string") byRun.set(r.runId, r);
        } catch {
          // 坏行跳过
        }
      }
    }
    const records = [...byRun.values()].sort((a, b) => a.at - b.at).slice(-MAX_RECORDS);
    return new HistoryIndex(dir, records);
  }

  add(record: RunRecord): void {
    const cleaned: RunRecord = {
      runId: record.runId,
      at: record.at,
      app: record.app,
      taskText: clipText(record.taskText, MAX_TASK_CHARS),
      outcome: record.outcome,
      summary: clipText(record.summary, MAX_SUMMARY_CHARS),
    };
    const rest = this.records.filter((r) => r.runId !== cleaned.runId);
    this.records = [...rest, cleaned].slice(-MAX_RECORDS);
    try {
      mkdirSync(this.dir, { recursive: true });
      // 同 runId 可能重复写入：整份重写保持紧凑，避免 jsonl 无限增长。
      const file = this.file;
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, this.records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      renameSync(tmp, file);
    } catch {
      // 历史记录写盘失败不影响运行
    }
  }

  all(): RunRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  /** 按任务词检索：词项重叠多的靠前，同 app 加分；返回实际记录（摘要截断到 maxChars）。 */
  search(
    query: string,
    opts: { app?: string | null; onlyThisApp?: boolean; limit?: number; maxChars?: number; after?: number } = {},
  ): RunRecord[] {
    const q = terms(query);
    if (q.size === 0) return [];
    const limit = opts.limit ?? 5;
    const maxChars = opts.maxChars ?? 300;
    const scored: Array<{ r: RunRecord; score: number }> = [];
    for (const r of this.records) {
      if (opts.onlyThisApp && r.app !== opts.app) continue;
      if (opts.after !== undefined && r.at < opts.after) continue;
      let overlap = 0;
      for (const t of terms(`${r.taskText} ${r.summary}`)) if (q.has(t)) overlap++;
      const appBonus = opts.app && r.app === opts.app ? 2 : 0;
      const score = overlap + appBonus;
      if (score <= 0) continue;
      scored.push({ r, score });
    }
    scored.sort((a, b) => b.score - a.score || b.r.at - a.r.at);
    return scored.slice(0, limit).map(({ r }) => ({ ...r, summary: clipText(r.summary, maxChars) }));
  }
}
