import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AnyTrajectoryEvent, BlobRef, Scope } from "./events.ts";
import { listRuns, listScopes, readRun, readScopeStream } from "./writer.ts";

/**
 * 轨迹保留（P3-6）：按时间清理已结束的运行，同时不碰处理账本、不误删还在用的截图。
 *
 * 三条硬规则：
 * 1. 只删**已结束**的运行（有 RunFinished）。没结束的可能是正在跑，也可能是崩溃留下的，
 *    两种都要留给恢复与排查；
 * 2. 处理账本（evolver 的 processed ledger）不在轨迹里，清理不碰它；账本里指向已删运行的条目保留，
 *    它们只用于「不重复处理」，不要求文件还在；
 * 3. blob 按引用回收：同一个作用域内共享（去重），所以删运行之后要重新扫引用，只删没人引用的。
 */

const DAY = 24 * 60 * 60 * 1000;

export interface RunRef {
  scope: Scope;
  runId: string;
  /** 最后一条事件的时间；读不出时退回文件 mtime。 */
  lastAt: number;
  finished: boolean;
}

export interface RetentionPlan {
  deletable: RunRef[];
  keptUnfinished: RunRef[];
  keptRecent: RunRef[];
}

export interface RetentionResult {
  runs: number;
  blobs: number;
  bytes: number;
}

export function scopeKey(scope: Scope): string {
  return scope.kind === "user" ? "user" : join("account", scope.account_id);
}

/** 扫一遍轨迹根目录下的全部运行。 */
export function scanRuns(root: string): RunRef[] {
  const out: RunRef[] = [];
  for (const scope of listScopes(root)) {
    for (const runId of listRuns(root, scope)) {
      const { events } = readRun(root, scope, runId);
      const last = events.at(-1);
      const file = join(root, scopeKey(scope), "runs", runId, "events.jsonl");
      const fallback = existsSync(file) ? statSync(file).mtimeMs : 0;
      const at = last ? Date.parse(last.ts) : NaN;
      out.push({
        scope,
        runId,
        lastAt: Number.isFinite(at) ? at : fallback,
        finished: events.some((e) => e.type === "RunFinished"),
      });
    }
  }
  return out;
}

/** 算出哪些能删：已结束且最后活动早于截止时间。 */
export function planRetention(root: string, opts: { olderThanDays: number; now: number }): RetentionPlan {
  const cutoff = opts.now - opts.olderThanDays * DAY;
  const plan: RetentionPlan = { deletable: [], keptUnfinished: [], keptRecent: [] };
  for (const run of scanRuns(root)) {
    if (!run.finished) plan.keptUnfinished.push(run);
    else if (run.lastAt < cutoff) plan.deletable.push(run);
    else plan.keptRecent.push(run);
  }
  return plan;
}

/** 执行清理：删运行目录，再按剩余引用回收 blob。 */
export function applyRetention(root: string, plan: RetentionPlan): RetentionResult {
  let runs = 0;
  let blobs = 0;
  let bytes = 0;
  for (const run of plan.deletable) {
    const dir = join(root, scopeKey(run.scope), "runs", run.runId);
    if (!existsSync(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    runs++;
  }

  // 删完之后重新扫引用：同一作用域内 blob 是共享的，不能按运行目录直接删
  for (const scope of listScopes(root)) {
    const referenced = referencedIn(root, scope);
    const dir = join(root, scopeKey(scope), "blobs");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const sha = name.split(".")[0] ?? "";
      if (referenced.has(sha)) continue;
      const path = join(dir, name);
      try {
        bytes += statSync(path).size;
        rmSync(path, { force: true });
        blobs++;
      } catch {
        // 文件刚好被别人删掉：忽略
      }
    }
  }
  return { runs, blobs, bytes };
}

/** 某个作用域里仍被引用（运行事件 + 作用域事件流）的 blob sha。 */
function referencedIn(root: string, scope: Scope): Set<string> {
  const out = new Set<string>();
  const collect = (events: readonly AnyTrajectoryEvent[]): void => {
    for (const e of events) walk(e.payload, out);
  };
  collect(readScopeStream(root, scope).events);
  for (const runId of listRuns(root, scope)) collect(readRun(root, scope, runId).events);
  return out;
}

/** 事件里任何带 sha256 + kind 的引用都算（BlobRef 可能嵌在 payload 深处）。 */
export function collectBlobRefs(value: unknown, out: Set<BlobRef> = new Set()): Set<BlobRef> {
  walk(value, out, true);
  return out;
}

function walk(value: unknown, out: Set<string> | Set<BlobRef>, refs = false): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) walk(v, out, refs);
    return;
  }
  const o = value as Record<string, unknown>;
  if (refs && typeof o["sha256"] === "string" && (o["kind"] === "png" || o["kind"] === "xml") && typeof o["bytes"] === "number") {
    (out as Set<BlobRef>).add({ sha256: o["sha256"], kind: o["kind"] as "png" | "xml", bytes: o["bytes"] });
  }
  if (!refs && typeof o["sha256"] === "string") (out as Set<string>).add(o["sha256"]);
  for (const v of Object.values(o)) walk(v, out, refs);
}
