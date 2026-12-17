import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { SkillContent } from "./content.ts";
import { DEFAULT_CURATOR_INTERVAL_HOURS, loadCuratorState, runCurator } from "./curator.ts";
import { SkillManager } from "./manager.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const root = () => mkdtempSync(join(tmpdir(), "loop-curator-"));

function content(): SkillContent {
  return {
    name: "小红书进入通用设置",
    description: "从首页进入通用设置",
    app: "com.xingin.xhs",
    notes: "点我 → 菜单 → 设置",
    steps: [{ primitive: "act.tap", target: { text: "我" } }],
  };
}

describe("curator：间隔门控与生命周期维护", () => {
  test("首次调用只记时钟不立刻动技能库；间隔内不重复跑；到期后才归档", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    m.apply([{ op: "create", id: "xhs.old", content: content() }], { now: NOW - 40 * DAY, actor: "agent" });

    const first = runCurator(m, dir, { now: NOW });
    assert.equal(first.ran, false);
    assert.equal(first.reason, "first_seen");
    assert.deepEqual(first.transitions, []);
    assert.equal(m.get("xhs.old") !== null, true);
    assert.equal(loadCuratorState(dir).lastRunAt, NOW);

    const early = runCurator(m, dir, { now: NOW + HOUR });
    assert.equal(early.ran, false);
    assert.equal(early.reason, "not_due");

    const due = NOW + (DEFAULT_CURATOR_INTERVAL_HOURS + 1) * HOUR;
    const report = runCurator(m, dir, { now: due });
    assert.equal(report.ran, true);
    assert.deepEqual(
      report.transitions.map((t) => [t.id, t.to]),
      [["xhs.old", "archived"]],
    );
    assert.equal(m.get("xhs.old"), null);
    assert.equal(m.usageOf("xhs.old")!.state, "archived");
    assert.equal(loadCuratorState(dir).runCount, 1);
    assert.equal(readdirSync(join(dir, ".archive")).length, 1);
  });

  test("dryRun 只报告计划：不落盘、不改状态、不推进时钟", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    m.apply([{ op: "create", id: "xhs.dry", content: content() }], { now: NOW - 40 * DAY, actor: "agent" });
    const before = existsSync(join(dir, ".curator.json")) ? loadCuratorState(dir) : null;

    const dry = runCurator(m, dir, { now: NOW, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.ran, false);
    assert.deepEqual(
      dry.transitions.map((t) => [t.id, t.to]),
      [["xhs.dry", "archived"]],
    );
    assert.equal(m.get("xhs.dry") !== null, true, "dryRun 不归档");
    assert.equal(m.usageOf("xhs.dry")!.state, "candidate");
    assert.deepEqual(before, existsSync(join(dir, ".curator.json")) ? loadCuratorState(dir) : null);
    assert.equal(existsSync(join(dir, ".curator.json")), before !== null, "dryRun 不写时钟");
  });

  test("force 跳过间隔门控；可调 stale/archive 天数", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    m.apply([{ op: "create", id: "xhs.force", content: content() }], { now: NOW - 10 * DAY, actor: "agent" });
    m.recordOutcome("xhs.force", { ok: true, at: NOW - 3 * DAY });
    runCurator(m, dir, { now: NOW - 3 * DAY }); // 首次：只记时钟
    const r = runCurator(m, dir, { now: NOW, force: true, staleAfterDays: 2, archiveAfterDays: 30 });
    assert.equal(r.ran, true);
    assert.deepEqual(
      r.transitions.map((t) => [t.id, t.to]),
      [["xhs.force", "stale"]],
    );
    assert.equal(m.usageOf("xhs.force")!.state, "stale");
  });
});
