import { z } from "zod";
import type { DiagnosticHub } from "./diagnostic-hub";
import { random } from "./diagnostic-tls";
import { groups, phases, type TraceEvent, type TraceResponse } from "../../../shared/live-trace";
import type { Device } from "../../../shared/diagnostic-model";
const key = z.string().regex(/^[a-zA-Z0-9_-]{32}$/);
const identifier = z
  .string()
  .regex(/^[\p{L}\p{N}_.:/-]{1,100}$/u)
  .refine((x) => !/[:/]\/|\d{8}|^\/|\.\.|sk-|token=|bearer/i.test(x));
const span = z.string().regex(/^[a-z0-9_]{1,40}$/);
const n = z.int().nonnegative();
const row = z.strictObject({
  run: key,
  span,
  parent: span.optional(),
  at: n,
  order: n,
  kind: z.enum(Object.keys(groups) as TraceEvent["kind"][]),
  state: z.enum(Object.keys(phases) as TraceEvent["state"][]),
  name: identifier,
  source: identifier.optional(),
  target: identifier.optional(),
  hits: n.optional(),
  chars: n.optional(),
  ms: n.optional(),
  input: n.optional(),
  output: n.optional(),
  preview: z.string().max(360).optional(),
  rev: z
    .string()
    .regex(/^[a-f0-9]{10}$/)
    .optional(),
  partial: z.boolean().optional(),
  catalog: z.array(identifier).max(250).optional(),
});
const request = z.strictObject({
  op: z.enum(["state", "start", "stop", "mark", "analyze"]),
  level: z.enum(["deep", "trace"]).optional(),
  id: z.union([key, z.literal("")]).optional(),
  run: z.union([key, z.literal("")]).optional(),
  mark: z
    .strictObject({
      expected: z.string().trim().max(120),
      verdict: z.enum(["match", "miss", "wrong", "execution", "unknown"]),
      note: z.string().trim().max(500),
    })
    .optional(),
});
export function accept(h: DiagnosticHub, d: Device, cap: string | null, body: string) {
  const t = d.capture,
    now = Date.now();
  if (
    !t ||
    !d.level ||
    t.id !== cap ||
    t.until <= now ||
    d.expires <= now ||
    !h.server ||
    (t.level === "deep" && d.level !== "deep")
  )
    throw Error("追踪已结束");
  const lines = body.split("\n");
  if (lines.length > 128) throw Error();
  const rows = lines.map((line) => {
    const e = row.parse(JSON.parse(line));
    if (
      e.at < Math.max(d.since, t.until - 660000) ||
      e.at > now + 60000 ||
      (e.preview !== undefined && t.level !== "deep") ||
      e.span === e.parent
    )
      throw Error();
    return e;
  });
  h.db.transaction(() => {
    const put = h.q(
      "INSERT OR IGNORE INTO spans(device,run,span,num,at,version,body,session,skill,tool) VALUES(?,?,?,?,?,?,?,?,?,?)",
    );
    for (const e of rows)
      put.run(
        d.id,
        e.run,
        e.span,
        e.order,
        e.at,
        d.version,
        JSON.stringify(e),
        t.id,
        (e.kind === "skill" || e.kind === "selected") && e.state === "loaded" ? e.name : null,
        e.kind === "tool" ? e.name : null,
      );
  })();
}
export async function trace(h: DiagnosticHub, input: unknown): Promise<TraceResponse> {
  const a = request.parse(input),
    now = Date.now();
  const all = h.list().filter((x) => x.source === "lan");
  const d = a.id
    ? all.find((x) => x.id === a.id)
    : (all.find((x) => x.capture && x.capture.until > now) ?? all.find((x) => x.level) ?? all[0]);
  if (a.op !== "state" && (!d || d.id !== a.id)) throw Error("请重新选择设备");
  if (d && (a.op === "start" || a.op === "stop")) {
    if (a.op === "start") {
      if (!d.level || d.expires <= now || !h.server || now - d.last >= 45000) throw Error("设备离线或未授权追踪");
      if (d.capture && d.capture.until > now) throw Error("追踪已经开启");
      const level = a.level ?? "trace";
      if (level === "deep" && d.level !== "deep") throw Error("未获深度调试授权");
      d.capture = { id: random(), level, until: Math.min(now + 600000, d.expires) };
      h.note(d.id, level === "deep" ? "开始深度调试" : "开始实时追踪");
    } else {
      delete d.capture;
      h.note(d.id, "停止追踪");
    }
    h.save(d);
    h.sockets.get(d.id)?.send("sync");
  }
  const devices = all.map(({ id, alias, os, version, last, ai, expires, level, capture, traceAck }) => ({
    id,
    alias,
    os,
    version,
    ai,
    expires,
    level,
    ready: !!capture && traceAck === capture.id && now - last < 10000,
    capture: capture && capture.until > now ? capture : undefined,
    online: !!h.server && now - last < 45000 && expires > now,
  }));
  const id = d?.id ?? "";
  const summaries = h
    .q(
      "SELECT run,min(at) at,max(at) last,count(*) n,version,max(session) session, coalesce(max(skill),max(tool)) label FROM spans WHERE device=? GROUP BY run ORDER BY last DESC LIMIT 150",
    )
    .all(id) as (TraceResponse["runs"][number] & { session: string })[];
  if (a.op === "mark") {
    if (!a.mark || !a.run || !summaries.some((x) => x.run === a.run)) throw Error("记录已更新，请重新选择任务");
    h.q("INSERT OR REPLACE INTO trace_marks VALUES(?,?,?,?)").run(id, a.run, now, JSON.stringify(a.mark));
  }
  const marks = new Map(
    (h.q("SELECT run,body FROM trace_marks WHERE device=?").all(id) as { run: string; body: string }[]).map(
      (r) => [r.run, JSON.parse(r.body)],
    ),
  );
  const runs = summaries.map(({ session, ...x }) => ({
    ...x,
    current: session === d?.capture?.id,
    mark: marks.get(x.run),
  }));
  const run = a.run ?? "";
  const selected = run ? runs.find((x) => x.run === run) : runs[0];
  const items = h
    .q("SELECT body FROM spans WHERE device=? AND run=? ORDER BY at,num,span LIMIT 2500")
    .all(id, selected?.run ?? "") as { body: string }[];
  const events: TraceEvent[] = items.map((x) => JSON.parse(x.body));
  let analysis: string | undefined;
  if (a.op === "analyze") {
    if (!d?.ai || d.expires <= now || !run || !selected || !events.length || h.analyzing)
      throw Error("未授权、任务已失效或正在分析");
    h.analyzing = true;
    try {
      h.note(id, "操作员提交执行链给 Codex · 不含片段和人工标注");
      analysis = await h.analyze(
        d.os,
        events.slice(-150).map(({ preview, ...x }) => x),
      );
    } finally {
      h.analyzing = false;
    }
  }
  return {
    now,
    id,
    devices,
    runs,
    run: selected?.run ?? "",
    events,
    clipped: (selected?.n ?? 0) > events.length,
    analysis,
  };
}
