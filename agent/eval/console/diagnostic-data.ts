import { z } from "zod";
import { Database } from "bun:sqlite";
import { readFileSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { location } from "./inbox";
import { modules, states, kinds, reasons, type Item, type Head } from "../../../shared/diagnostic-model";
const natural = z.int().nonnegative();
const zone = z.enum(modules);
export const pick = z
  .array(zone)
  .min(1)
  .max(modules.length)
  .refine((a) => new Set(a).size === a.length);
export const os = z.enum(["windows", "macos", "linux"]);
export const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
export const policy = z
  .strictObject({
    level: z.enum(["trace", "deep"]).optional(),
    modules: pick,
    detail: z.boolean(),
    auto: z.boolean(),
    live: z.boolean(),
    ai: z.boolean(),
  })
  .refine((p) => !p.level || (p.detail && p.live && p.modules.length === modules.length));
export const pair = z.strictObject({
  alias: z
    .string()
    .trim()
    .regex(/^[\p{L}\p{N} _.-]{1,32}$/u),
  os,
  version,
  policy,
  expires: natural,
  since: natural,
});
const head = z.strictObject({
  schema: z.literal(1),
  os,
  version,
  from: natural,
  to: natural,
  modules: pick,
  detail: z.boolean(),
  ai: z.boolean(),
  truncated: z.boolean(),
  log: z.boolean(),
});
const item = z.strictObject({
  at: natural,
  area: zone,
  kind: z.enum(kinds),
  state: z.enum(Object.keys(states) as Item["state"][]),
  ms: natural.max(604800000).nullable(),
  ref: natural,
  cause: z.enum(Object.keys(reasons) as Item["cause"][]),
  seq: natural,
});
export const day = 86400000;
export function decode(body: string, now = Date.now()) {
  if (body.length > 180000) throw Error("诊断包过大");
  try {
    const lines = body.trim().split("\n");
    const h = head.parse(JSON.parse(lines.shift()!));
    if (
      lines.length > 500 ||
      h.from > h.to ||
      h.from < now - 7 * day ||
      h.to > now + 60000 ||
      h.to - h.from > 7 * day
    )
      throw Error();
    const events = lines.map((line) => {
      const e = item.parse(JSON.parse(line));
      if (
        e.at < h.from ||
        e.at > h.to ||
        !h.modules.includes(e.area) ||
        (!h.detail && !["failed", "retry", "warning"].includes(e.state))
      )
        throw Error();
      return e;
    });
    return { h, events };
  } catch {
    throw Error("诊断包格式或时间范围无效，请导入最近 7 天的 LOOP JSONL 诊断包");
  }
}
const sql = readFileSync(join(import.meta.dir, "../../../shared/diagnostic.sql"), "utf8");
function localLogs(h: Head): Item[] {
  const result: Item[] = [];
  if (!process.env.LOOP_DB || process.env.LOOP_DIAGNOSTIC_LOG) {
    const path = process.env.LOOP_DIAGNOSTIC_LOG || join(homedir(), ".loop/logs/loop.log");
    const fd = openSync(path, "r");
    try {
      const end = fstatSync(fd).size,
        start = Math.max(0, end - 1048576);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      const seen = new Map<string, number>();
      for (const line of buf.toString().split("\n").reverse()) {
        const hit = line.match(/^\[([0-9T:Z.-]+)\s+(WARN|ERROR)\s+([\w:.-]+)\]/);
        if (!hit) continue;
        const at = Date.parse(hit[1]);
        if (!(at >= h.from && at <= h.to)) continue;
        const area =
          /plugin|mcp/.test(hit[3]) || /motionharness/i.test(line)
            ? "plugin"
            : /model|llm/.test(hit[3]) || line.includes("模型")
              ? "model"
              : /agent/.test(hit[3])
                ? "agent"
                : "app";
        if (!h.modules.includes(area)) continue;
        const cause = /motionharness/i.test(line)
          ? "motion"
          : /timeout|timed out|超时/i.test(line)
            ? "timeout"
            : /429/.test(line)
              ? "quota"
              : /permission/i.test(line)
                ? "permission"
                : "unknown";
        const key = [at, area, hit[2], cause].join("-");
        seen.set(key, (seen.get(key) || 0) + 1);
        result.push({
          at,
          area,
          kind: hit[2] === "WARN" ? "warn" : "fault",
          state: hit[2] === "WARN" ? "warning" : "failed",
          ms: null,
          ref: 0,
          cause,
          seq: seen.get(key)!,
        });
      }
      h.log = true;
    } finally {
      closeSync(fd);
    }
  }
  return result;
}
export function localReport(from: number, to: number, selected: Head["modules"], detail: boolean) {
  let db: Database;
  try {
    db = new Database(location(), { readonly: true });
  } catch {
    throw Error("无法读取本机 LOOP 数据。请先启动桌面端，或改用导入诊断包。");
  }
  try {
    const h: Head = {
      schema: 1,
      os: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
      version: "0.0.0",
      from,
      to,
      modules: selected,
      detail,
      ai: false,
      log: false,
      truncated: false,
    };
    const rows = db
      .query(sql)
      .values(from, to, JSON.stringify(selected), Number(detail))
      .map(
        ([at, area, kind, state, ms, ref, cause, seq]) => ({ at, area, kind, state, ms, ref, cause, seq }) as Item,
      );
    try {
      rows.push(...localLogs(h));
    } catch {
      /* a missing file is shown separately */
    }
    h.truncated = rows.length > 500;
    return [h, ...rows.sort((a, b) => b.at - a.at).slice(0, 500)].map((x) => JSON.stringify(x)).join("\n");
  } finally {
    db.close();
  }
}
