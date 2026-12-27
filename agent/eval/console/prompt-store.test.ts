import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptStore } from "./prompt-store";
import { usageByCapability } from "./lens-api";
import type { LensRun } from "../../../shared/lens";

function fixture(fn: (store: PromptStore, file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "loop-prompt-"));
  const file = join(dir, "loop-prompts.json");
  const db = new Database(":memory:");
  try {
    writeFileSync(file, "{}");
    fn(new PromptStore(db, file), file);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
test("only the matching template goes into a build, stale edits fail and restore removes override", () => {
  fixture((store, file) => {
    const id = "prompt/identity";
    const original = store.list().find((a) => a.id === id)!;
    const q = { id, parent: original.rev, base: original.rev, body: original.body + "\n变更", run: "origin", call: 1 };
    const saved = store.save(q);
    const release = () => JSON.parse(readFileSync(file, "utf8"));
    expect(release()).toEqual({ identity: { body: q.body, base: q.base } });
    expect(store.list().find((a) => a.id === id)?.rev).toBe(saved.rev);
    expect(() => store.save({ ...q, body: "过时的改动" })).toThrow("另一窗口");
    expect(store.history(id)).toHaveLength(1);
    expect(store.history(id)[0].run).toBe("origin");
    const newer = store.list([{ ...original, rev: "other", body: "新默认" }])[0];
    expect(newer.stale).toBeTrue();
    expect(newer.body).toBe("新默认");
    store.save({ ...q, parent: saved.rev, body: original.body });
    expect(release()).toEqual({});
    expect(store.history(id)[0].before).toBe(q.body);
  });
});
test("reject unknown prompt, invalid placeholders, conflicts and lock contention without altering release", () => {
  fixture((store, file) => {
    const asset = store.list().find((a) => a.id === "prompt/mcp.error")!;
    const q = { id: asset.id, parent: asset.rev, base: asset.rev, body: asset.body + "\n检查" };
    expect(() => store.save({ ...q, id: "../x" })).toThrow();
    expect(() => store.save({ ...q, body: "删了数据字段" })).toThrow("缺少原有变量");
    expect(() => store.save({ ...q, body: q.body + "{{新增}}" })).toThrow("未定义");
    expect(() => store.save({ ...q, body: q.body + "\n<<<<<<<" })).toThrow("冲突");
    writeFileSync(file + ".lock", "busy");
    expect(() => store.save(q)).toThrow("其他窗口");
    expect(store.history()).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe("{}");
  });
});
test("catalog reports distinct captured tasks with actual tool calls", () => {
  const call = { parts: [{ kind: "系统", id: "identity" }], tools: ["offered"], decisions: [{ name: "used" }] };
  const usage = usageByCapability([
    { id: "a", calls: [call, call] },
    { id: "b", calls: [call] },
  ] as unknown as LensRun[]);
  expect(usage["工具|offered"]).toBeUndefined();
  expect(usage["工具|used"]).toEqual({ run: "a", count: 2, call: 1 });
  expect(usage["规则|identity"].count).toBe(2);
});
