import type { HistoryIndex } from "./history.ts";
import { clipText, terms } from "./history.ts";
import type { MemoryEntry, MemoryStore, MemoryTarget } from "./store.ts";

/**
 * 记忆召回（P2）：一次运行开始时按 app 与任务词从记忆存储和历史索引里挑相关条目，
 * 拼成带固定围栏的 `<memory-context>` 块。运行中途不重取（调用方在运行开始时调用一次，冻结）。
 *
 * 排序：置顶条目优先，其次 app 匹配、与任务词的重叠数、最近使用/创建时间。
 * 预算：按行截断，装不下的条目跳过（后面更短的条目仍可能装入）；返回的 block 总长不超过预算。
 */

export const DEFAULT_RECALL_BUDGET = 1500;
export const MEMORY_FENCE_OPEN = "<memory-context>";
export const MEMORY_FENCE_CLOSE = "</memory-context>";
const HEADERS: Record<MemoryTarget, string> = {
  memory: "MEMORY (your personal notes):",
  user: "USER PROFILE (who the user is):",
};
const HISTORY_HEADER = "RECENT RUNS (from this account, background only):";

export interface RecallQuery {
  app?: string | null;
  /** 已锁定目标时，仅召回本应用与通用记忆。 */
  onlyThisApp?: boolean;
  taskText: string;
  now: number;
  budgetChars?: number;
  /** 历史索引最多带几条（默认 3）。 */
  historyLimit?: number;
}

export interface RecallResult {
  block: string;
  entryIds: string[];
  count: number;
  historyRunIds: string[];
}

export function scoreMemory(entry: MemoryEntry, q: ReadonlySet<string>, app?: string | null): number {
  let score = entry.pinned ? 100 : 0;
  if (app && entry.app === app) score += 5;
  const t = terms(entry.text);
  for (const term of q) if (t.has(term)) score += 2;
  return score;
}

export function buildMemoryBlock(opts: {
  store: MemoryStore;
  history?: HistoryIndex;
  query: RecallQuery;
}): RecallResult {
  const { store, history, query } = opts;
  const budget = query.budgetChars ?? DEFAULT_RECALL_BUDGET;
  const q = terms(query.taskText);
  void query.now;
  const ranked = store
    .list()
    .filter(e => !query.onlyThisApp || !e.app || e.app === query.app)
    .map((e) => ({ e, score: scoreMemory(e, q, query.app) }))
    .sort(
      (a, b) =>
        Number(b.e.pinned) - Number(a.e.pinned) ||
        b.score - a.score ||
        (b.e.lastUsedAt ?? b.e.createdAt) - (a.e.lastUsedAt ?? a.e.createdAt),
    );

  let used = MEMORY_FENCE_OPEN.length + MEMORY_FENCE_CLOSE.length + 2;
  const sections: string[] = [];
  const entryIds: string[] = [];
  let count = 0;

  for (const target of ["memory", "user"] as const) {
    let lines: string[] = [];
    let open = false;
    for (const { e } of ranked) {
      if (e.target !== target) continue;
      const line = `- ${e.text}`;
      const cost = line.length + 1 + (open ? 0 : HEADERS[target].length + 1);
      if (used + cost > budget) continue;
      lines.push(line);
      entryIds.push(e.id);
      count += 1;
      used += cost;
      open = true;
    }
    if (lines.length > 0) sections.push([HEADERS[target], ...lines].join("\n"));
  }

  const historyRunIds: string[] = [];
  if (history) {
    const hits = history.search(query.taskText, {
      app: query.app ?? null,
      onlyThisApp: query.onlyThisApp,
      limit: query.historyLimit ?? 3,
      maxChars: 120,
    });
    const lines: string[] = [];
    let open = false;
    for (const r of hits) {
      const line = `- ${new Date(r.at).toISOString().slice(0, 10)} ${clipText(r.taskText, 60)} → ${r.outcome}：${clipText(r.summary, 80)}`;
      const cost = line.length + 1 + (open ? 0 : HISTORY_HEADER.length + 1);
      if (used + cost > budget) continue;
      lines.push(line);
      historyRunIds.push(r.runId);
      count += 1;
      used += cost;
      open = true;
    }
    if (lines.length > 0) sections.push([HISTORY_HEADER, ...lines].join("\n"));
  }

  if (sections.length === 0) return { block: "", entryIds: [], count: 0, historyRunIds: [] };
  const block = [MEMORY_FENCE_OPEN, ...sections, MEMORY_FENCE_CLOSE].join("\n");
  return { block, entryIds, count, historyRunIds };
}
