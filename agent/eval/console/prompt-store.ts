import { Database } from "bun:sqlite";
import { z } from "zod";
import { readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promptRev, type PromptSet } from "../../../shared/live-prompts";
import { checkChange } from "./asset-review";
import { publicAssets } from "./assets";
import { inspectRun } from "./lens-analysis";
import { promptEvidence } from "./prompt-evidence";
import type { Asset } from "./domain";
import type { LensRun } from "../../../shared/lens";

const change = z
  .object({
    id: z.string(),
    parent: z.string(),
    base: z.string(),
    body: z.string().max(60000),
    run: z.string().max(180).optional(),
    call: z.number().int().positive().optional(),
  })
  .strict();
type RecordRow = {
  no: number;
  id: string;
  at: number;
  base: string;
  before: string;
  body: string;
  run: string | null;
  step: number | null;
};
const file = resolve(import.meta.dir, "../../../shared/loop-prompts.json");
const normalize = (s: string) => s.replaceAll("\r\n", "\n");
export class PromptStore {
  constructor(
    private db: Database,
    private path = file,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS prompt_edits(no INTEGER PRIMARY KEY,id TEXT,at INTEGER,base TEXT,before TEXT,body TEXT,run TEXT,step INTEGER)",
    );
  }
  private read(): PromptSet {
    return z
      .record(z.string(), z.object({ base: z.string(), body: z.string().min(1).max(60000) }).strict())
      .parse(JSON.parse(readFileSync(this.path, "utf8")));
  }
  list(assets = publicAssets(), set = this.read()): Asset[] {
    return assets.map((a) => {
      if (!a.prompt) return a;
      const v = set[a.id.slice(7)];
      return {
        ...a,
        original: a.body,
        base: a.rev,
        stale: !!v && v.base !== a.rev,
        ...(v?.base === a.rev ? { body: v.body, rev: promptRev(v.body) } : {}),
      };
    });
  }
  save(input: unknown) {
    const q = change.parse(input);
    const lock = this.path + ".lock";
    let fd: number;
    try {
      fd = openSync(lock, "wx");
    } catch {
      throw Error("其他窗口正在保存，稍后重试。");
    }
    const tmp = this.path + "." + randomUUID() + ".tmp";
    try {
      const set = this.read();
      const a = this.list(publicAssets(), set).find((x) => x.prompt && x.id === q.id);
      if (!a || a.id === "prompt/ERRAND_SYSTEM") throw Error("该模板没有启用的调用入口");
      if (a.rev !== q.parent || a.base !== q.base) throw Error("内容已被另一窗口或源码更新。请复制改动，刷新后核对。");
      const body = normalize(q.body);
      const problems = checkChange(a.body, body);
      if (problems.length) throw Error(problems.join("，"));
      const key = q.id.slice(7);
      if (body === a.original) delete set[key];
      else set[key] = { base: q.base, body };
      // Never store request text, paths, review metadata or history in the release file.
      writeFileSync(
        tmp,
        JSON.stringify(Object.fromEntries(Object.entries(set).sort(([a], [b]) => a.localeCompare(b))), null, 2) + "\n",
        { flag: "wx" },
      );
      this.db.transaction(() => {
        this.db.run("INSERT INTO prompt_edits(id,at,base,before,body,run,step) VALUES(?,?,?,?,?,?,?)", [
          q.id,
          Date.now(),
          q.base,
          a.body,
          body,
          q.run ?? null,
          q.call ?? null,
        ]);
        renameSync(tmp, this.path);
      })();
      return { id: a.id, rev: promptRev(body) };
    } finally {
      closeSync(fd);
      try {
        unlinkSync(tmp);
      } catch {}
      unlinkSync(lock);
    }
  }
  history(id?: string) {
    return this.db
      .query<
        RecordRow,
        [string | null, string | null]
      >("SELECT * FROM prompt_edits WHERE (? IS NULL OR id=?) ORDER BY no DESC LIMIT 100")
      .all(id ?? null, id ?? null);
  }
  verify(no: number, runs: LensRun[]) {
    const row = this.db.query<RecordRow, [number]>("SELECT * FROM prompt_edits WHERE no=?").get(no);
    const asset = this.list().find((a) => a.id === row?.id);
    if (!row || !asset) throw Error("找不到该次修改");
    return verifyEdit(row, asset, runs);
  }
}

export function verifyEdit(row: RecordRow, asset: Asset, runs: LensRun[]) {
  const sorted = [...runs].sort((a, b) => b.at - a.at);
  function match(r: LensRun, body: string, step?: number) {
    const template = { ...asset, body, rev: promptRev(body) };
    const i = r.calls.findIndex(
      (c, i) =>
        (!step || i === step - 1) &&
        promptEvidence(c.parts, [template], r.method).some(
          (p) =>
            p.matches.some((a) => a.id === row.id) &&
            (p.part.rev === template.rev ||
              p.text === body ||
              (p.part.id !== row.id.slice(7) &&
                p.part.kind !== "工具定义" &&
                !body.includes("{{") &&
                body.length >= 12 &&
                p.text?.split(/\n\n/).includes(body))),
        ),
    );
    if (i < 0) return;
    const c = r.calls[i];
    return {
      run: r.id,
      call: i + 1,
      at: r.at,
      question: r.question || r.task,
      method: r.method,
      model: c.model,
      role: c.role,
      status: c.status,
      stop: c.stop,
      ms: c.ms,
      input: c.input,
      output: c.output,
      answer: c.text?.slice(0, 600),
      issues: inspectRun(r)
        .findings.filter((f) => f.call === i + 1)
        .map((f) => f.title),
    };
  }
  const before = sorted
    .filter((r) => r.at < row.at && (!row.run || r.id === row.run))
    .map((r) => match(r, row.before, row.step ?? undefined))
    .find(Boolean);
  const after = sorted
    .filter((r) => r.at >= row.at)
    .map((r) => match(r, row.body))
    .filter((v) => !!v);
  const paired =
    before?.question &&
    after.find(
      (a) =>
        a.question === before.question &&
        a.method === before.method &&
        a.role === before.role &&
        a.model === before.model,
    );
  return { before, after: paired || after[0], same: !!paired, active: asset.body === row.body };
}
