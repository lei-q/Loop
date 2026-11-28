/**
 * 调用记录: one JSON line per tool call that went through an extension, in
 * `~/.loop/audit/YYYY-MM.jsonl` (next to settings.json). Arguments are only hashed and cut short,
 * results are never stored: the record says what was asked and whether it was allowed.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface AuditEntry {
  thread?: string;
  scope: "chat" | "errand";
  source: string;
  tool: string;
  level: string;
  args: unknown;
  /** auto | allow-once | allow-thread | allow-always | deny | blocked */
  decision: string;
  ms?: number;
  isError?: boolean;
  resultBytes?: number;
  note?: string;
}

export function auditDir(): string | null {
  const p = process.env.LOOP_SETTINGS;
  return p ? join(dirname(p), "audit") : null;
}

export function writeAudit(e: AuditEntry, now = new Date()) {
  const dir = auditDir();
  if (!dir) return;
  let json = "";
  try {
    json = JSON.stringify(e.args ?? {});
  } catch {}
  const line = JSON.stringify({
    ts: now.getTime(),
    thread: e.thread ?? "",
    scope: e.scope,
    source: e.source,
    tool: e.tool,
    level: e.level,
    argsHash: createHash("sha256").update(json).digest("hex").slice(0, 16),
    argsPreview: json.length > 200 ? `${json.slice(0, 200)}…` : json,
    decision: e.decision,
    ms: e.ms ?? null,
    isError: e.isError ?? false,
    resultBytes: e.resultBytes ?? null,
    note: e.note ?? "",
  });
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${now.toISOString().slice(0, 7)}.jsonl`), line + "\n");
  } catch (err) {
    console.error(`[loop-agent] audit: ${(err as Error).message}`);
  }
}
