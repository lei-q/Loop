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
  test("同义搜索意图只共享已验证的导航前缀，保留数量和禁止条件", async () => {
    const { candidateNavigations, navigationIntent, navigationHints, localTrials } = await import("./navigation-skills.ts");
    const store = knowledgeWith(0);
    const JUDGED = { source: "exploration" as const, runId: "sample", judged: "dual_judge" as const };
    store.admit({ app: APP, fingerprints: [{ nodeId: "home", fingerprint: "fp-home" }, { nodeId: "mine", fingerprint: "fp-mine" }] }, JUDGED, NOW);
    const steps = [
      { from: "home", action: { primitive: "act.tap", args: {}, target: { text: "搜索" } }, to: "mine" },
      STEPS[1]!,
    ];
    const templates = ["在小红书搜索“{参数}”看笔记", "在小红书搜索“{参数}”看作者"];
    for (const [i, template] of templates.entries()) {
      const pb = { id: "pb-search-" + i, app: APP, template, steps };
      store.admit({ app: APP, playbooks: [pb], playbookOutcomes: ["common", "r" + i].map(runId =>
        ({ playbookId: pb.id, success: true, runId })) }, JUDGED, NOW);
    }
    assert.equal(store.findPlaybooks("请帮我在小红书搜一下“{参数}”看作者", NOW)[0]?.playbook.id, "pb-search-1");
    assert.deepEqual(store.findPlaybooks("在小红书搜索“{参数}”看作者，不要打开主页", NOW), []);
    assert.equal(navigationIntent("在小红书搜索“{参数}”禁止点击"), null);
    const [fragment] = candidateNavigations(store, NOW);
    assert.equal(fragment?.steps.length, 1);
    assert.equal(fragment?.outcomes.length, 3);
    assert.equal(fragment?.steps[0]?.action.primitive, "act.tap");
    const dir = mkdtempSync(join(tmpdir(), "loop-nav-index-"));
    const [candidate] = localTrials(store, dir, NOW, true);
    assert.ok(candidate);
    const manager = SkillManager.open(join(dir, "skills"));
    assert.deepEqual(manager.get(candidate.skill.id)?.dependency?.sources, ["pb-search-0", "pb-search-1"]);
    const environment = {
      appVersion: "9.49.0",
      locale: "zh-CN",
      layout: "portrait" as const,
      runId: "trial",
      verifiedAt: NOW,
    };
    manager.recordOutcome(candidate.skill.id, {
      ok: true,
      trialVersion: candidate.skill.version,
      at: NOW,
      appVersion: environment.appVersion,
      environment,
    });
    const hints = (node = "home", goal = "在小红书搜索「私人关键词」看视频", width = 720) =>
      navigationHints(
        localTrials(store, dir, NOW),
        node,
        { version: "9.49.0", locale: "zh-CN" },
        { width, height: 1280 },
        goal,
      );
    assert.match(hints().join(""), /本机验证.*搜索/);
    assert.doesNotMatch(hints().join(""), /私人关键词|pb-search|看作者/);
    assert.deepEqual(hints("mine"), []);
    assert.deepEqual(hints("home", "打开设置"), []);
    assert.deepEqual(hints("home", undefined, 1920), []);
    store.admit({ app: APP, invalidate: { nodes: ["mine"] } }, JUDGED, NOW);
    assert.deepEqual(candidateNavigations(store, NOW), []);
    assert.deepEqual(hints(),[]);
  });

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
    assert.deepEqual(manager.get(r.id!)?.dependency, {
      playbookId: "pb-1", version:store.playbook("pb-1")!.revision!.version, sources:["pb-1"],
    });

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
