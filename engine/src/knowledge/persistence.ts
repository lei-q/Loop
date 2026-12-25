import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// 日志增量记录写入前的位置，崩溃恢复时只补齐未写完的尾部。
function appendAudit(path: string, content: string): void {
  const { offset, lines } = JSON.parse(content) as { offset: number; lines: string };
  const bytes = Buffer.from(lines);
  const fd = openSync(path, "a", 0o600);
  try {
    let written = fstatSync(fd).size - offset;
    if (written < 0 || written > bytes.length) throw new Error("入库审计位置不一致");
    while (written < bytes.length) {
      const count = writeSync(fd, bytes, written, bytes.length - written);
      if (!count) throw new Error("入库审计写入失败");
      written += count;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 保留已有 JSON 文件的读写契约。SQLite 写锁按目录串行化短事务；提交后才投影文件。
 * 多文件写到一半退出时，下一次打开按同一批完整内容恢复，重复投影也是幂等的。
 */
export function withSnapshot<T>(dir: string, work: (writes: Map<string, string>) => T): T {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, ".changes.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS pending (file TEXT PRIMARY KEY, content TEXT NOT NULL)");
    const project = () => {
      for (const { file, content } of db.prepare("SELECT file, content FROM pending").all()) {
        if (typeof file !== "string" || !/^[a-zA-Z0-9_.-]+\.jsonl?$/.test(file) || typeof content !== "string") {
          throw new Error("知识快照文件无效");
        }
        const path = join(dir, file);
        if (file === "admissions.jsonl") {
          appendAudit(path, content);
          continue;
        }
        writeFileSync(path + ".tmp", content, { mode: 0o600, flush: true });
        renameSync(path + ".tmp", path);
      }
      db.exec("DELETE FROM pending");
    };
    db.exec("BEGIN IMMEDIATE");
    project();
    const writes = new Map<string, string>();
    const result = work(writes);
    if (result instanceof Promise) throw new Error("知识快照事务内只能执行同步操作");
    if (writes.size) {
      const insert = db.prepare("INSERT INTO pending VALUES (?, ?)");
      for (const [file, value] of writes) insert.run(file, value);
      db.exec("COMMIT; BEGIN IMMEDIATE");
      project();
    }
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

export function readSnapshot<T>(dir: string, read: () => T): T {
  return existsSync(join(dir, ".changes.sqlite")) ? withSnapshot(dir, read) : read();
}

export function readJson<T>(file: string, fallback: T): T {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : fallback;
}
