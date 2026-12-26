import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DiagnosticHub } from "./diagnostic-hub";
import { decode, day } from "./diagnostic-data";
import { modules } from "../../../shared/diagnostic-model";
import { random } from "./diagnostic-tls";

const now = Date.now();
const header = {
  schema: 1,
  os: "macos",
  version: "0.2.39",
  from: now - 10000,
  to: now,
  modules,
  detail: true,
  ai: false,
  truncated: false,
  log: true,
};
const event = {
  area: "pc",
  kind: "codex",
  state: "failed",
  at: now - 100,
  ref: 1,
  cause: "motion",
  ms: 5000,
  seq: 1,
} as const;
const body = (row: unknown = event, h: unknown = header) => JSON.stringify(h) + "\n" + JSON.stringify(row);
test("diagnostic file schema excludes free text, invalid times and unauthorized categories", () => {
  expect(decode(body()).events[0]).toEqual(event);
  for (const input of [
    body({ ...event, text: "content" }),
    body({ ...event, kind: "private" }),
    body({ ...event, at: now + 1 }),
    body(event, { ...header, modules: ["app"] }),
    body(event, { ...header, from: now - 8 * day }),
    "not JSONL",
  ]) {
    expect(() => decode(input)).toThrow();
  }
});
async function fixture(fn: (h: DiagnosticHub) => Promise<void>) {
  const folder = mkdtempSync(join(tmpdir(), "loop-hub-"));
  const h = new DiagnosticHub(folder, true, async (os, events) => JSON.stringify({ os, events }));
  try {
    await fn(h);
  } finally {
    h.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
test("file import is idempotent, AI requires authorization, removal clears reports", () =>
  fixture(async (h) => {
    for (let i = 0; i < 2; i++) {
      const v = await h.act({ op: "file", file: body() });
      expect(v.events).toHaveLength(1);
      expect(v.devices[0].errors).toBe(1);
    }
    const id = h.list()[0].id;
    await expect(h.act({ op: "analyze", id })).rejects.toThrow();
    await expect(h.act({ op: "pull", id })).rejects.toThrow();
    expect((await h.act({ op: "remove", id })).events.length).toBe(0);
    expect(h.q("SELECT * FROM records").all()).toHaveLength(0);
  }));
test(
  "single-use TLS pairing, scoped jobs, deduplication, expiry and retention",
  () =>
    fixture(async (h) => {
      h.start("127.0.0.1", 0);
      const url = "https://" + h.listening + "/v1/";
      const post = async (path: string, token: string, data: string, extra = {}) =>
        fetch(url + path, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, ...extra },
          body: data,
          tls: { rejectUnauthorized: false },
        });
      const token = (await h.act({ op: "invite" })).invite!.split(".")[2];
      const input = JSON.stringify({
        alias: "QA",
        os: header.os,
        version: header.version,
        since: now - 60000,
        expires: now + day,
        policy: { detail: true, auto: true, live: false, modules: ["pc"], ai: false },
      });
      expect((await post("pair", random(), input)).status).toBe(403);
      const r = await post("pair", token, input);
      const credential = ((await r.json()) as { token: string }).token;
      expect((await post("pair", token, input)).status).toBe(403);
      const id = h.list()[0].id;
      await expect(h.act({ op: "pull", id, modules: ["phone"] })).rejects.toThrow();
      await expect(h.act({ op: "live", id })).rejects.toThrow();
      const v = await h.act({ op: "pull", id, modules: ["pc"] });
      const job = v.devices[0].pending!;
      const extra = { "x-batch": job.id, "x-mode": "manual" };
      const good = body(event, { ...header, from: job.from, to: job.to, modules: ["pc"] });
      expect((await post("push", credential, body(), extra)).status).toBe(422);
      expect((await post("push", random(), good, extra)).status).toBe(401);
      for (let i = 0; i < 2; i++) expect((await post("push", credential, good, extra)).status).toBe(204);
      expect((await h.act({ op: "state", id })).reports).toHaveLength(1);
      h.clean(now + day + 10000);
      expect((await post("push", credential, good, extra)).status).toBe(401);
      h.clean(now + 10 * day);
      expect(h.list()).toHaveLength(0);
      expect(h.q("SELECT * FROM records").all()).toHaveLength(0);
    }),
  20000,
);
test.skipIf(!process.env.LOOP_DIAG_BIN)(
  "Rust client ↔ WSS notification ↔ HTTPS report ↔ revocation",
  () =>
    fixture(async (h) => {
      h.start("127.0.0.1", 0);
      const data = {
        alias: "QA",
        address: h.listening,
        invite: (await h.act({ op: "invite" })).invite,
        days: 1,
        history: 30,
        policy: { modules, ai: false, auto: true, live: true, detail: true, level: "trace" },
      };
      const p = Bun.spawn([process.env.LOOP_DIAG_BIN!, "support::tests::roundtrip", "--ignored", "--nocapture"], {
        env: { ...process.env, LOOP_DIAG_TEST: JSON.stringify(data) },
        stdout: "inherit",
        stderr: "inherit",
      });
      try {
        for (let i = 0; i < 200 && !h.list()[0]?.last && p.exitCode === null; i++) await Bun.sleep(50);
        const id = h.list()[0]?.id;
        if (id) {
          await h.trace({ op: "start", id });
          await h.act({ op: "live", id });
          await h.act({ op: "pull", id });
        }
        expect(await p.exited).toBe(0);
        const v = await h.act({ op: "state", id });
        const traced = await h.trace({ op: "state", id });
        expect(traced.events.filter((e) => e.kind === "pc").map((x) => x.state)).toEqual(["start", "failed"]);
        expect(traced.events.some((x) => x.parent === "s1")).toBe(true);
        expect(traced.events.filter((x) => x.kind === "phone").map((x) => x.state)).toEqual([
          "start",
          "retry",
          "done",
        ]);
        expect(
          traced.events.some((x) => x.kind === "plugin" && x.name === "render_motion" && x.state === "done"),
        ).toBe(true);
        expect(JSON.stringify(traced)).not.toContain("private-");
        expect(new Set(v.reports.map((x) => x.mode))).toEqual(new Set(["live", "manual", "auto"]));
        const report = v.reports.find((r) => r.mode === "manual")!;
        const rows = await h.act({ op: "state", id, report: report.id });
        expect(rows.events).toHaveLength(report.count);
        expect(rows.events.some((e) => e.cause === "timeout")).toBe(false);
        expect(v.events.some((e) => e.cause === "motion")).toBe(true);
        expect(JSON.stringify(v)).not.toContain("private-");
        expect(v.devices[0].expires <= Date.now()).toBe(true);
      } finally {
        if (p.exitCode === null) p.kill();
      }
    }),
  30000,
);

test("local reader projects only known fields and never stores message bodies", () =>
  fixture(async (h) => {
    const prev = process.env.LOOP_DB,
      old = process.env.LOOP_DIAGNOSTIC_LOG;
    try {
      process.env.LOOP_DB = join(h.folder, "loop.db");
      process.env.LOOP_DIAGNOSTIC_LOG = join(h.folder, "loop.log");
      const db = new Database(process.env.LOOP_DB, { create: true });
      db.exec(`CREATE TABLE chat_trace(id,at,ms,tools,patches);
    CREATE TABLE run_step(at,method,run_id,ai_calls,ai_ms,result,ms,reason);
    CREATE TABLE run(id,skill_id,ended_at,status,started_at,error);
    CREATE TABLE errand(ended_at,created_at,status,error);
    CREATE TABLE computer_task(id,created_at,ended_at,status,error,codex_thread_id);
    CREATE TABLE computer_task_event(task_id,created_at,kind);
    INSERT INTO computer_task VALUES('secret',${now - 20000},${now},'failed','timeout private goal','secret');`);
      db.close();
      writeFileSync(
        process.env.LOOP_DIAGNOSTIC_LOG,
        "[" + new Date(now).toISOString() + " ERROR loop_core::plugin] timeout secret",
      );
      const v = await h.act({ op: "local", modules: ["pc", "plugin"], detail: false });
      expect(v.events.map((e) => e.cause)).toEqual(["timeout", "timeout"]);
      expect(JSON.stringify(v)).not.toContain("secret");
    } finally {
      if (prev === undefined) delete process.env.LOOP_DB;
      else process.env.LOOP_DB = prev;
      if (old === undefined) delete process.env.LOOP_DIAGNOSTIC_LOG;
      else process.env.LOOP_DIAGNOSTIC_LOG = old;
    }
  }));

test("authorized analysis passes only selected structured events to the reviewer", () =>
  fixture(async (h) => {
    const view = await h.act({ op: "file", file: body(event, { ...header, ai: true }) });
    const id = view.selected;
    const res = await h.act({ op: "analyze", id, modules: ["pc"] });
    const input = JSON.parse(res.analysis!);
    expect(input.os).toBe("macos");
    expect(input.events).toHaveLength(1);
    expect(input.events[0].cause).toBe("motion");
    expect(res.analysis).not.toContain(id);
    expect(h.q("SELECT * FROM audit").all()).toHaveLength(2);
  }));

test(
  "analysis snapshot holds source code, not receiver storage",
  () =>
    fixture(async (h) => {
      const { snapshot } = await import("./diagnostic-codex");
      const target = join(h.folder, "analysis");
      await snapshot(target);
      expect(await Bun.file(join(target, "src-tauri/src/support/mod.rs")).exists()).toBe(true);
      expect(await Bun.file(join(target, "agent/computer/codex/task.ts")).exists()).toBe(true);
      expect(await Bun.file(join(target, "diagnostic.sqlite")).exists()).toBe(false);
      expect(await Bun.file(join(target, "output/loop-console/diagnostic-identity.json")).exists()).toBe(false);
    }),
  30000,
);

test("live trace: consent, per-device and capture isolation, deep snippets, marks and bounded retention", () =>
  fixture(async (h) => {
    h.start("127.0.0.1", 0);
    const post = async (path: string, token: string, body: string, cap = "") =>
      fetch("https://" + h.listening + "/v1/" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "x-capture": cap },
        body,
        tls: { rejectUnauthorized: false },
      });
    const enroll = async (level?: string) => {
      const invite = (await h.act({ op: "invite" })).invite!.split(".")[2];
      const t = Date.now();
      const resp = await post(
        "pair",
        invite,
        JSON.stringify({
          alias: "QA",
          os: "macos",
          version: "0.2.41",
          since: t - 1000,
          expires: t + day,
          policy: { modules, detail: true, auto: false, ai: true, live: true, level },
        }),
      );
      const d = h.list().at(-1)!;
      d.last = Date.now();
      h.save(d);
      return { id: d.id, token: ((await resp.json()) as { token: string }).token };
    };
    const base = await enroll();
    await expect(h.trace({ op: "start", id: base.id })).rejects.toThrow();
    const basic = await enroll("trace");
    await expect(h.trace({ op: "start", id: basic.id, level: "deep" })).rejects.toThrow();
    const cap = (await h.trace({ op: "start", id: basic.id })).devices.find((d) => d.id === basic.id)!.capture!.id;
    const a = {
      run: random(),
      span: "s1",
      parent: "root",
      order: 1,
      at: Date.now(),
      kind: "skill",
      name: "video-production",
      state: "loaded",
    };
    const deep = JSON.stringify({ ...a, preview: "private excerpt" });
    expect((await post("trace", basic.token, deep, cap)).status).toBe(422);
    expect((await post("trace", basic.token, JSON.stringify({ ...a, raw: "private" }), cap)).status).toBe(422);
    expect((await post("trace", base.token, JSON.stringify(a), cap)).status).toBe(422);
    for (let n = 0; n < 2; n++)
      expect((await post("trace", basic.token, JSON.stringify(a), cap)).status).toBe(204);
    expect((await h.trace({ op: "state", id: basic.id })).events).toHaveLength(1);
    await h.trace({ op: "stop", id: basic.id });
    expect((await post("trace", basic.token, JSON.stringify(a), cap)).status).toBe(422);
    const { id, token } = await enroll("deep");
    const grant = (await h.trace({ op: "start", level: "deep", id })).devices.find((d) => d.id === id)!.capture!;
    expect((await post("trace", token, deep, grant.id)).status).toBe(204);
    const mark = { verdict: "match" as const, expected: a.name, note: "local only" };
    const v = await h.trace({ op: "mark", id, run: a.run, mark });
    expect(v.runs[0].mark).toEqual(mark);
    expect(v.events[0].preview).toBe("private excerpt");
    const output = (await h.trace({ op: "analyze", id, run: a.run })).analysis!;
    expect(output).toContain(a.name);
    expect(output).not.toMatch(/private excerpt|local only/);
    expect((await h.trace({ op: "state", id: basic.id })).runs[0].mark).toBeUndefined();
    h.clean(grant.until + 1);
    expect((await post("trace", token, deep, grant.id)).status).toBe(422);
    expect((await h.trace({ op: "state", id })).events).toHaveLength(1);
    await h.act({ op: "remove", id });
    expect(h.q("SELECT * FROM trace_marks").all()).toHaveLength(0);
    h.clean(Date.now() + day * 7 + 1);
    expect(h.q("SELECT * FROM spans").all()).toHaveLength(0);
  }));
