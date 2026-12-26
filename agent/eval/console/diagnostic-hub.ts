import { accept, trace } from "./trace-store";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import mdns from "multicast-dns";
import { z } from "zod";
import { identity, random, addresses, hash } from "./diagnostic-tls";
import { decode, pair, pick, localReport, day, version } from "./diagnostic-data";
import { modules, areas, reasons, type Device, type View, type Report } from "../../../shared/diagnostic-model";
import { askCodex } from "./diagnostic-codex";
const ttl = 7 * day;
const hours = (n: number) => n * 3600000;
type RecordRow = { id: string; body: string; token: string };
type Socket = Bun.ServerWebSocket<{ id: string }>;
const check = (ok: unknown, msg = "请求无效") => {
  if (!ok) throw Error(msg);
};
const mode = z.enum(["manual", "auto", "live"]);
const key = z.string().regex(/^[a-zA-Z0-9_-]{32}$/);
const choice = z.object({
  op: z.enum([
    "state",
    "start",
    "stop",
    "invite",
    "cancel",
    "pull",
    "live",
    "end",
    "remove",
    "local",
    "file",
    "analyze",
  ]),
  ip: z.string().optional(),
  id: z.string().max(64).optional(),
  minutes: z.union([z.literal(15), z.literal(30), z.literal(60), z.literal(360), z.literal(1440)]).default(30),
  modules: pick.default(modules),
  detail: z.boolean().default(true),
  file: z.string().max(180000).optional(),
  report: z.string().max(64).optional(),
});
export class DiagnosticHub {
  db: Database;
  server?: Bun.Server<{ id: string }>;
  mdns?: mdns.MulticastDNS;
  advertised = false;
  sockets = new Map<string, Socket>();
  invite?: { value: string; until: number };
  clients = new Map<string, { count: number; reset: number }>();
  listening = "";
  fingerprint = "";
  timer: ReturnType<typeof setInterval>;
  analyzing = false;
  constructor(
    readonly folder: string,
    readonly test = false,
    readonly analyze = askCodex,
  ) {
    this.db = new Database(join(folder, "diagnostic.sqlite"), { create: true });
    this.db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,token TEXT UNIQUE,body TEXT);
    CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,device TEXT,at INTEGER,mode TEXT,head TEXT,count INTEGER);
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS records(num INTEGER PRIMARY KEY,device TEXT,at INTEGER,body TEXT,version TEXT,UNIQUE(device,body));
    CREATE TABLE IF NOT EXISTS membership(report TEXT REFERENCES reports(id) ON DELETE CASCADE,num INTEGER REFERENCES records(num) ON DELETE CASCADE,PRIMARY KEY(report,num));
    CREATE INDEX IF NOT EXISTS membership_record ON membership(num);
    CREATE INDEX IF NOT EXISTS timeline ON records(device,at);
    CREATE TABLE IF NOT EXISTS spans(device TEXT,run TEXT,span TEXT,num INTEGER,at INTEGER,version TEXT,body TEXT,session TEXT,skill TEXT,tool TEXT,PRIMARY KEY(device,run,span,num));
    CREATE INDEX IF NOT EXISTS trace_order ON spans(device,run,at,num);
    CREATE TABLE IF NOT EXISTS trace_marks(device TEXT,run TEXT,at INTEGER,body TEXT,PRIMARY KEY(device,run));
    CREATE TABLE IF NOT EXISTS audit(device TEXT,at INTEGER,note TEXT);
    `);
    this.clean();
    for (const d of this.list())
      if (d.capture) {
        delete d.capture;
        this.save(d);
        this.note(d.id, "调试台重启，追踪已结束");
      }
    this.timer = setInterval(() => this.clean(), 30000);
    this.timer.unref();
  }
  trace(input: unknown) {
    return trace(this, input);
  }
  q(sql: string) {
    return this.db.query(sql);
  }
  clean(now = Date.now()) {
    for (const table of ["records", "reports", "audit", "spans", "trace_marks"])
      this.q("DELETE FROM " + table + " WHERE at<?").run(now - ttl);
    for (const [ip, x] of this.clients) if (now > x.reset) this.clients.delete(ip);
    if (this.invite && this.invite.until <= now) this.invite = undefined;
    for (const d of this.list()) {
      if (d.capture && d.capture.until <= now) {
        delete d.capture;
        this.save(d);
      }
      if (d.expires <= now) {
        this.sockets.get(d.id)?.close();
        this.q("UPDATE devices SET token=NULL WHERE id=?").run(d.id);
        if (d.expires + ttl < now) this.remove(d.id);
      } else if (d.pending && d.pending.to < now - hours(1)) {
        this.note(d.id, "请求超时，已取消");
        delete d.pending;
        this.save(d);
      }
    }
  }
  list(): Device[] {
    return (this.q("SELECT body FROM devices").all() as RecordRow[]).map((r) => JSON.parse(r.body));
  }
  device(id: string) {
    const r = this.q("SELECT body FROM devices WHERE id=?").get(id) as RecordRow | null;
    if (!r) throw Error("设备已移除，请刷新");
    return JSON.parse(r.body) as Device;
  }
  note(id: string, text: string) {
    this.q("INSERT INTO audit VALUES(?,?,?)").run(id, Date.now(), text);
  }
  save(d: Device) {
    this.q("UPDATE devices SET body=? WHERE id=?").run(JSON.stringify(d), d.id);
  }
  remove(id: string) {
    this.sockets.get(id)?.close();
    for (const t of ["reports", "records", "audit", "spans", "trace_marks"])
      this.q("DELETE FROM " + t + " WHERE device=?").run(id);
    this.q("DELETE FROM devices WHERE id=?").run(id);
  }
  stop() {
    this.invite = undefined;
    this.advertised = false;
    try {
      this.mdns?.destroy();
    } catch {
      /* A failed multicast bind has no socket to close. */
    }
    this.mdns = undefined;
    this.server?.stop(true);
    this.server = undefined;
    this.sockets.clear();
    this.listening = "";
    for (const device of this.list().filter((d) => d.source === "lan")) {
      delete device.capture;
      device.liveUntil = 0;
      delete device.pending;
      this.save(device);
    }
  }
  close() {
    clearInterval(this.timer);
    this.stop();
    this.db.close();
  }
  start(ip: string, port = 17323) {
    check(!this.server, "接收服务已经开启");
    check(this.test ? ip === "127.0.0.1" : addresses().includes(ip), "请选择本机局域网地址");
    const { ca, cert, key: privateKey } = identity(this.folder);
    this.fingerprint = hash(ca);
    const hub = this;
    this.server = Bun.serve<{ id: string }>({
      hostname: ip,
      port,
      tls: { key: privateKey, cert },
      maxRequestBodySize: 190000,
      idleTimeout: 15,
      websocket: {
        maxPayloadLength: 256,
        idleTimeout: 55,
        open(ws) {
          hub.sockets.get(ws.data.id)?.close();
          hub.sockets.set(ws.data.id, ws);
          ws.send("sync");
        },
        message(ws) {
          ws.close();
        },
        close(ws) {
          if (hub.sockets.get(ws.data.id) === ws) hub.sockets.delete(ws.data.id);
        },
      },
      async fetch(req, server) {
        const deny = (status: number) => new Response(null, { status });
        const path = new URL(req.url).pathname;
        const remote = server.requestIP(req)?.address;
        if (!remote || req.headers.has("origin")) return deny(403);
        const now = Date.now();
        const limiter = hub.clients.get(remote) ?? { count: 0, reset: now + 60000 };
        if (limiter.reset <= now) {
          limiter.count = 0;
          limiter.reset = now + 60000;
        }
        if (++limiter.count > 180 || hub.clients.size > 512) return deny(429);
        hub.clients.set(remote, limiter);
        if (path === "/v1/ca" && req.method === "GET") return new Response(ca);
        try {
          const auth = req.headers.get("authorization")?.match(/^Bearer ([\w-]{32})$/)?.[1];
          if (!auth) return deny(401);
          if (path === "/v1/pair" && req.method === "POST") {
            const body = pair.parse(await req.json());
            if (!hub.invite || hub.invite.until < Date.now() || hub.invite.value !== auth || !hub.server)
              return deny(403);
            if (
              body.expires <= now ||
              body.expires > now + ttl + 60000 ||
              body.since < now - day - 60000 ||
              body.since > now + 60000
            )
              return deny(422);
            const id = random(),
              token = random();
            const d: Device = {
              id,
              ...body.policy,
              alias: body.alias,
              os: body.os,
              version: body.version,
              last: 0,
              errors: 0,
              online: false,
              source: "lan",
              expires: body.expires,
              since: body.since,
              liveUntil: 0,
            };
            hub.q("INSERT INTO devices VALUES(?,?,?)").run(id, hash(token), JSON.stringify(d));
            hub.invite = undefined;
            hub.note(id, "客户端已授权");
            return Response.json({ token });
          }
          const token = hash(auth);
          const lookup = () => hub.q("SELECT body FROM devices WHERE token=?").get(token) as RecordRow | null;
          const raw = lookup();
          if (!raw) return deny(401);
          const d: Device = JSON.parse(raw.body);
          if (d.expires <= now) return deny(401);
          if (path === "/v1/notify" && req.method === "GET") {
            if (server.upgrade(req, { data: { id: d.id } })) return;
            return deny(400);
          }
          if (path === "/v1/revoke" && req.method === "POST") {
            delete d.capture;
            d.expires = now;
            d.liveUntil = 0;
            delete d.pending;
            hub.save(d);
            hub.q("UPDATE devices SET token=NULL WHERE id=?").run(d.id);
            hub.sockets.get(d.id)?.close();
            hub.note(d.id, "客户端已解除授权");
            return deny(204);
          }
          if (path === "/v1/next" && req.method === "GET") {
            d.last = now;
            d.version = version.parse(req.headers.get("x-loop-version"));
            if (d.capture && req.headers.get("x-capture") === d.capture.id && d.traceAck !== d.capture.id) {
              d.traceAck = d.capture.id;
              hub.note(d.id, "客户端已就绪");
            }
            hub.save(d);
            return Response.json({
              job: d.pending ?? null,
              liveUntil: d.liveUntil,
              capture: d.capture && d.capture.until > now ? d.capture : undefined,
            });
          }
          if (path === "/v1/trace" && req.method === "POST") {
            const body = await req.text(),
              current = lookup();
            if (!current) return deny(401);
            accept(hub, JSON.parse(current.body), req.headers.get("x-capture"), body);
            return deny(204);
          }
          if (path === "/v1/push" && req.method === "POST") {
            const body = await req.text();
            const current = lookup();
            if (!current || !hub.server) return deny(401);
            hub.ingest(
              JSON.parse(current.body),
              key.parse(req.headers.get("x-batch")),
              mode.parse(req.headers.get("x-mode")),
              body,
            );
            return deny(204);
          }
          return deny(404);
        } catch {
          return deny(422);
        }
      },
    });
    this.listening = ip + ":" + this.server.port;
    if (!this.test && ip !== "127.0.0.1") {
      try {
        const discovery = mdns({ interface: ip, bind: "0.0.0.0", reuseAddr: true });
        this.mdns = discovery;
        const type = "_loopdiag._tcp.local";
        const tag = this.fingerprint.slice(0, 10).replaceAll("_", "x");
        const name = "LOOP-" + tag + "." + type;
        const host = "loop-" + tag + ".local";
        const pin = this.fingerprint,
          port = this.server.port!;
        let sent = 0;
        const failed = () => {
          if (this.mdns === discovery) this.advertised = false;
        };
        const announce = () => {
          if (Date.now() - sent < 300 || this.mdns !== discovery) return;
          sent = Date.now();
          discovery.respond(
            {
              answers: [
                { type: "PTR", name: type, data: name, ttl: 30 },
                { type: "SRV", name, data: { port, target: host, priority: 0, weight: 0 }, ttl: 30 },
                { type: "TXT", name, data: [Buffer.from("pin=" + pin), Buffer.from("ip=" + ip)], ttl: 30 },
                { type: "A", name: host, data: ip, ttl: 30 },
              ],
            },
            (err) => {
              if (this.mdns === discovery) this.advertised = !err;
            },
          );
        };
        discovery
          .on("error", failed)
          .on("warning", failed)
          .on("ready", announce)
          .on("query", (q) => {
            if (q.questions?.some((k) => [type, name, host].includes(k.name))) announce();
          });
      } catch {
        this.advertised = false;
      }
    }
  }
  ingest(d: Device, id: string, how: string, body: string) {
    const now = Date.now();
    const { h, events } = decode(body, now);
    check(d.expires > now && h.from >= d.since && h.to <= d.expires && d.os === h.os && h.ai === d.ai);
    check(h.modules.every((x) => d.modules.includes(x)) && (!h.detail || d.detail));
    const prior = this.q("SELECT device FROM reports WHERE id=?").get(id) as { device: string } | null;
    if (prior) {
      check(prior.device === d.id);
      return;
    }
    if (how === "manual") {
      const j = d.pending;
      check(
        j &&
          j.id === id &&
          h.from === j.from &&
          h.to === j.to &&
          h.detail === j.detail &&
          String(h.modules) === String(j.modules),
      );
      delete d.pending;
    } else if (how === "auto") check(d.auto && !h.detail && events.length > 0);
    else if (how === "live") check(d.live && d.liveUntil >= now && h.from >= now - 120000);
    else check(d.source !== "lan");
    this.db.transaction(() => {
      if (events.length || how !== "live") {
        this.q("INSERT INTO reports VALUES(?,?,?,?,?,?)").run(
          id,
          d.id,
          now,
          how,
          JSON.stringify(h),
          events.length,
        );
        const put = this.q("INSERT OR IGNORE INTO records(device,at,body,version) VALUES(?,?,?,?)");
        const link = this.q(
          "INSERT OR IGNORE INTO membership SELECT ?,num FROM records WHERE device=? AND body=?",
        );
        for (const e of events) {
          const line = JSON.stringify(e);
          put.run(d.id, e.at, line, h.version);
          link.run(id, d.id, line);
        }
        this.note(
          d.id,
          (
            {
              auto: "自动上报",
              manual: "手动调取",
              live: "实时诊断",
              file: "文件导入",
              local: "本机分析",
            } as Record<string, string>
          )[how] +
            " · " +
            events.length +
            " 条",
        );
      }
      d.last = now;
      d.version = h.version;
      this.save(d);
    })();
  }
  async act(input: unknown): Promise<View> {
    const a = choice.parse(input),
      now = Date.now();
    let id = a.id || "",
      analysis: string | undefined;
    if (a.op === "start") {
      try {
        this.start(a.ip || "", this.test ? 0 : 17323);
      } catch (e) {
        throw Error("开启接收失败，请检查所选网卡及端口 17323 是否被占用。" + (e as Error).message);
      }
    } else if (a.op === "stop") this.stop();
    else if (a.op === "invite") {
      check(this.server, "请先开启接收");
      this.invite = { value: random(), until: now + 600000 };
    } else if (a.op === "cancel") this.invite = undefined;
    else if (a.op === "remove") {
      this.remove(id);
      id = "";
    } else if (a.op === "local" || a.op === "file") {
      const body =
        a.op === "local" ? localReport(now - a.minutes * 60000, now, a.modules, a.detail) : a.file || "";
      const { h } = decode(body);
      id = a.op === "local" ? "local" : "file-" + hash(body);
      const d: Device = {
        id,
        alias: a.op === "file" ? "离线包 · " + id.slice(5, 11) : "本机 LOOP",
        os: h.os,
        version: h.version,
        source: a.op,
        auto: false,
        live: false,
        ai: h.ai,
        modules: h.modules,
        detail: h.detail,
        online: false,
        last: now,
        expires: now + ttl,
        since: now - ttl,
        liveUntil: 0,
        errors: 0,
      };
      if (a.op === "local" || !this.list().some((d) => d.id === id)) {
        this.q("INSERT OR REPLACE INTO devices VALUES(?,NULL,?)").run(id, JSON.stringify(d));
        this.ingest(d, random(), a.op, body);
      }
    } else if (["live", "end", "pull"].includes(a.op)) {
      const d = this.device(id);
      check(d.source === "lan" && d.expires > now, "设备授权已结束");
      if (a.op === "pull") {
        check(!d.pending, "仍有调取请求等待接收");
        check(a.modules.every((m) => d.modules.includes(m)) && (!a.detail || d.detail), "超出授权范围");
        const from = Math.max(d.since, now - a.minutes * 60000);
        check(from <= now, "请检查两端系统时间");
        d.pending = { id: random(), from, to: now, modules: a.modules, detail: a.detail };
        this.note(id, "请求调取 · " + a.minutes + " 分钟");
      } else if (a.op === "live") {
        check(d.live && this.server && now - d.last < 45000, "需要在线并授权实时诊断");
        check(d.liveUntil <= now, "实时诊断已经开启");
        d.liveUntil = Math.min(d.expires, now + 600000);
        this.note(id, "开始 10 分钟实时诊断");
      } else {
        delete d.pending;
        d.liveUntil = 0;
        this.note(id, "停止实时及待处理请求");
      }
      this.save(d);
      this.sockets.get(id)?.send("sync");
    }
    const devices = this.list()
      .map((d) => {
        const row = this.q(
          "SELECT count(*) n FROM records WHERE device=? AND at>=? AND json_extract(body,'$.state')='failed'",
        ).get(d.id, now - day) as { n: number };
        return {
          ...d,
          online: !!this.server && d.source === "lan" && d.expires > now && now - d.last < 45000,
          errors: row.n,
        };
      })
      .sort((x, y) => y.errors - x.errors || y.last - x.last);
    const current = devices.find((d) => d.id === id) ?? devices[0];
    id = current?.id || "";
    const reports = (
      this.q("SELECT * FROM reports WHERE device=? ORDER BY at DESC LIMIT 40").all(id) as any[]
    ).map((r) => ({ ...r, head: JSON.parse(r.head) }) as Report);
    const report = reports.find((r) => r.id === a.report);
    const h = report?.head;
    const rows = report
      ? this.q(
          "SELECT r.body,r.version FROM records r JOIN membership m ON r.num=m.num WHERE m.report=? AND r.device=? ORDER BY r.at DESC,r.num DESC",
        ).all(report.id, id)
      : this.q(
          "SELECT body,version FROM records WHERE device=? AND at BETWEEN ? AND ? ORDER BY at DESC,num DESC LIMIT 5001",
        ).all(id, now - ttl, now + 60000);
    const events = rows
      .slice(0, 5000)
      .map((r: any) => ({ ...JSON.parse(r.body), version: r.version }))
      .filter(
        (e) =>
          !h || (h.modules.includes(e.area) && (h.detail || ["failed", "retry", "warning"].includes(e.state))),
      );
    const audit = this.q("SELECT at,note FROM audit WHERE device=? ORDER BY rowid DESC LIMIT 60").all(
      id,
    ) as View["audit"];
    const findings = (
      this.q(
        `SELECT json_extract(body,'$.area') area,json_extract(body,'$.cause') cause,COUNT(DISTINCT device) devices,count(*) n
      FROM records WHERE at>=? AND json_extract(body,'$.state')='failed' AND device IN
      (SELECT id FROM devices WHERE json_extract(body,'$.source')='lan') GROUP BY area,cause HAVING devices>=2 ORDER BY devices DESC,n DESC LIMIT 5`,
      ).all(now - day) as any[]
    ).map((r) => ({
      label: areas[r.area as keyof typeof areas] + " · " + reasons[r.cause as keyof typeof reasons][0],
      devices: r.devices,
      count: r.n,
    }));
    if (a.op === "analyze") {
      check(
        current && id === a.id && (current.source === "local" || (current.ai && current.expires > now)),
        "没有 Codex 分析授权",
      );
      check(!a.report || report, "记录已更新，请重新选择报告");
      const subset = events.filter((e) => a.modules.includes(e.area)).slice(0, 150);
      check(subset.length && !this.analyzing, "没有可分析的记录或正在分析");
      this.analyzing = true;
      try {
        this.note(id, "操作员提交 Codex 只读分析 · " + subset.length + " 条");
        analysis = await this.analyze(current.os, subset);
      } finally {
        this.analyzing = false;
      }
    }
    const i = this.invite;
    return {
      now,
      ips: this.test ? ["127.0.0.1"] : addresses(),
      listening: this.listening,
      advertised: this.advertised,
      invite: i && i.until > now ? "LD1." + this.fingerprint + "." + i.value : undefined,
      until: i?.until,
      devices,
      events,
      reports,
      audit,
      more: rows.length > 5000,
      findings,
      analysis,
      selected: id,
    };
  }
}
