import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { SkillContent } from "./content.ts";
import { SkillManager } from "./manager.ts";
import { buildSkillBlock } from "./recall.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const root = () => mkdtempSync(join(tmpdir(), "loop-skill-recall-"));

function content(over: Partial<SkillContent> = {}): SkillContent {
  return {
    name: "小红书进入通用设置",
    description: "从首页进入通用设置",
    app: "com.xingin.xhs",
    notes: "先点「我」，再点设置",
    steps: [{ primitive: "act.tap", target: { text: "我" } }],
    ...over,
  };
}

describe("技能说明层召回（P3）", () => {
  test("只取当前 app 或通用技能；active 排在 candidate 前；归档不进块", () => {
    const m = SkillManager.open(root());
    m.apply([{ op: "create", id: "xhs.cand", content: content({ name: "候选技能" }) }], { now: NOW, actor: "agent" });
    m.apply([{ op: "create", id: "xhs.act", content: content({ name: "生效技能" }) }], { now: NOW, actor: "agent" });
    m.recordOutcome("xhs.act", { ok: true, at: NOW + 1 });
    m.apply([{ op: "create", id: "xhs.arch", content: content({ name: "归档技能" }) }], { now: NOW, actor: "agent" });
    m.apply([{ op: "archive", id: "xhs.arch" }], { now: NOW + 2, actor: "curator" });
    m.apply([{ op: "create", id: "other.act", content: content({ name: "别的 app", app: "com.other.app" }) }], { now: NOW, actor: "agent" });
    m.apply([{ op: "create", id: "any.act", content: content({ name: "通用技能", app: null }) }], { now: NOW, actor: "agent" });

    const r = buildSkillBlock(m, { app: "com.xingin.xhs" });
    assert.equal(r.count, 3);
    const lines = r.block.split("\n");
    assert.match(lines[0]!, /生效技能/);
    assert.ok(!r.block.includes("归档技能"));
    assert.ok(!r.block.includes("别的 app"));
    assert.match(r.block, /通用技能/);
    assert.match(r.block, /要点：先点「我」，再点设置/);
  });

  test("条数与字符预算：超出时截断并标注省略", () => {
    const m = SkillManager.open(root());
    for (let i = 0; i < 4; i++) m.apply([{ op: "create", id: `xhs.s${i}`, content: content({ name: `技能${i}`, notes: "x".repeat(200) }) }], { now: NOW + i, actor: "agent" });
    const r = buildSkillBlock(m, { app: "com.xingin.xhs", limit: 2 });
    assert.equal(r.count, 2);
    const small = buildSkillBlock(m, { app: "com.xingin.xhs", maxChars: 60 });
    assert.ok(small.block.length <= 60, small.block);
    assert.match(small.block, /…/);
    assert.equal(small.count, 1);
    const none = buildSkillBlock(m, { app: "com.none.app" });
    assert.equal(none.count, 0);
    assert.equal(none.block, "");
  });
});
