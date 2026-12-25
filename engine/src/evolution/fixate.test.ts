import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { KnowledgeStore } from "../knowledge/store.ts";
import { fixatePlaybook, fixatedSkill, stepsFromPlaybook } from "./fixate.ts";
import { SkillManager } from "../skills/manager.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const APP = "com.xingin.xhs";

const STEPS = [
  { from: "home", action: { primitive: "act.tap", args: {}, target: { content_desc: "我" } }, to: "mine" },
  { from: "mine", action: { primitive: "act.input", args: { text: "{{参数}}" }, target: null }, to: "mine" },
  { from: "mine", action: { primitive: "act.tap", args: {}, target: { text: "设置" } }, to: "settings" },
];

function knowledgeWith(successes: number): KnowledgeStore {
  const store = KnowledgeStore.open(mkdtempSync(join(tmpdir(), "loop-fixate-")));
  store.admit(
    {
      app: APP,
      nodes: [
        { id: "home", name: "首页", kind: null, fingerprints: [], deepLink: null, isHome: true, lastVerifiedVersion: null },
        { id: "mine", name: "我的", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null },
        { id: "settings", name: "设置", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null },
      ],
      playbooks: [{ id: "pb-1", app: APP, template: "进设置", steps: STEPS.map((s) => ({ ...s })) }],
    },
    { source: "exploration", runId: null, judged: "dual_judge" },
    NOW - 1000,
  );
  for (let i = 0; i < successes; i++) {
    store.admit(
      { app: APP, playbookOutcomes: [{ playbookId: "pb-1", success: true }] },
      { source: "reuse", runId: null, judged: "run_verified" },
      NOW,
    );
  }
  return store;
}

describe("固化：可信流程 → 技能候选", () => {
  test("步骤转成技能步骤：保留原语、参数与文字定位；不带坐标", () => {
    const steps = stepsFromPlaybook(STEPS);
    assert.deepEqual(steps, [
      { from: "home", to: "mine", primitive: "act.tap", target: { content_desc: "我" } },
      { from: "mine", to: "mine", primitive: "act.input", args: { text: "{{参数}}" } },
      { from: "mine", to: "settings", primitive: "act.tap", target: { text: "设置" } },
    ]);
  });

  test("只有可信流程可以固化；固化后是候选，第一次使用成功才生效；重复固化幂等", () => {
    const store = knowledgeWith(3);
    const manager = SkillManager.open(mkdtempSync(join(tmpdir(), "loop-fixate-skills-")));

    const built = fixatedSkill(store, "pb-1", NOW);
    assert.ok(!("error" in built));
    if (!("error" in built)) {
      assert.match(built.id, /^fix\.xhs\.[0-9a-f]{8}$/);
      assert.equal(built.content.app, APP);
      assert.equal(built.content.steps.length, 3);
      assert.match(built.content.name, /固化流程：进设置/);
      assert.match(built.content.notes, /来源流程：pb-1/);
    }

    const r = fixatePlaybook(manager, store, "pb-1", { now: NOW });
    assert.equal(r.ok, true);
    assert.ok(r.id);
    assert.equal(manager.usageOf(r.id!)!.state, "candidate");
    assert.equal(manager.get(r.id!)!.createdBy, "agent");

    const again = fixatePlaybook(manager, store, "pb-1", { now: NOW + 1 });
    assert.equal(again.ok, true);
    assert.equal(again.existing, true);
    assert.equal(manager.list().length, 1);

    const used = manager.recordOutcome(r.id!, { ok: true, at: NOW + 2 });
    assert.equal(used.state, "active");
  });

  test("未达可信的流程、不存在的流程都拒绝固化", () => {
    const weak = knowledgeWith(1);
    const manager = SkillManager.open(mkdtempSync(join(tmpdir(), "loop-fixate-weak-")));
    const r = fixatePlaybook(manager, weak, "pb-1", { now: NOW });
    assert.equal(r.ok, false);
    assert.match(r.error!, /只有可信流程/);

    const missing = fixatePlaybook(manager, weak, "pb-404", { now: NOW });
    assert.equal(missing.ok, false);
    assert.match(missing.error!, /没有流程/);
    assert.equal(manager.list().length, 0);
  });
});
