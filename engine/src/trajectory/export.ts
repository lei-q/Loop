import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BlobRef, Scope } from "./events.ts";
import { collectBlobRefs, scopeKey } from "./retention.ts";
import { readRun } from "./writer.ts";

/**
 * 导出一次运行（P3-6）：把事件与它引用的截图/控件树打成一个自包含目录，能离线重放。
 *
 * 导出目录仍按轨迹的目录结构摆（`<scope>/runs/<runId>` + `<scope>/blobs`）——
 * 这样 `readRun` / `readBlob` 直接就能读，不需要第二套读取器；重放工具也不用改。
 */

export interface ExportResult {
  dir: string;
  events: number;
  /** 复制成功的 blob 数。 */
  blobs: number;
  bytes: number;
  /** 事件里引用但源目录已经没有的 blob：导出照样完成，但要如实记下来。 */
  missing: BlobRef[];
}

export interface ExportOptions {
  root: string;
  scope: Scope;
  runId: string;
  outDir: string;
  now?: () => number;
}

export function exportRun(opts: ExportOptions): ExportResult {
  const { events } = readRun(opts.root, opts.scope, opts.runId);
  if (events.length === 0) throw new Error(`找不到运行 ${opts.runId}（作用域 ${scopeKey(opts.scope)}）`);

  const key = scopeKey(opts.scope);
  const runDir = join(opts.outDir, key, "runs", opts.runId);
  mkdirSync(runDir, { recursive: true });
  copyFileSync(join(opts.root, key, "runs", opts.runId, "events.jsonl"), join(runDir, "events.jsonl"));

  const refs = collectBlobRefs(events.map((e) => e.payload));
  let blobs = 0;
  let bytes = 0;
  const missing: BlobRef[] = [];
  for (const ref of refs) {
    const from = join(opts.root, key, "blobs", `${ref.sha256}.${ref.kind}`);
    if (!existsSync(from)) {
      missing.push(ref);
      continue;
    }
    const toDir = join(opts.outDir, key, "blobs");
    mkdirSync(toDir, { recursive: true });
    copyFileSync(from, join(toDir, `${ref.sha256}.${ref.kind}`));
    blobs++;
    bytes += ref.bytes;
  }

  const manifest = {
    version: 1,
    exportedAt: new Date((opts.now ?? Date.now)()).toISOString(),
    scope: opts.scope,
    runId: opts.runId,
    events: events.length,
    blobs,
    missingBlobs: missing.length,
    schemaVersion: events[0]?.schema_version ?? null,
  };
  writeFileSync(join(opts.outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  return { dir: opts.outDir, events: events.length, blobs, bytes, missing };
}
