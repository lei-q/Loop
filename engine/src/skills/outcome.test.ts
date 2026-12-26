import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import type { SkillContent } from "./content.ts";
import { SkillManager } from "./manager.ts";
import { recordSkillOutcomes, skillsUsedIn } from "./outcome.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const root = () => mkdtempSync(join(tmpdir(), "loop-skill-outcome-"));

function content(): SkillContent {
  return { name: "技能", description: "说明", app: "com.xingin.xhs", notes: "", steps: [{ primitive: "act.tap", target: { text: "我" } }] };
}

function action(skillId: string | null, version = "v-1"): AnyTrajectoryEvent {
  return {
    event_id: "tap-1",
    type: "ActionRequested",
    payload: {
      primitive: "act.tap",
      channel: "L1",
      args: {},
      target: null,
      via_skill: skillId ? { skill_id: skillId, version } : null,
      inverse: null,
    },
  } as unknown as AnyTrajectoryEvent;
}

describe("技能使用结果回写（P3）", () => {
  test("只取 via_skill 标出的技能，去重；成功让候选变成生效，失败只记次数", () => {
    const events = [action("fix.xhs.abc"), action("fix.xhs.abc"), action(null), action("fix.xhs.def")];
    assert.deepEqual(skillsUsedIn(events), [
      { id: "fix.xhs.abc", version: "v-1" },
      { id: "fix.xhs.def", version: "v-1" },
    ]);

    const m = SkillManager.open(root());
    m.apply([{ op: "create", id: "fix.xhs.abc", content: content() }], { now: NOW, actor: "agent" });
    const executed = { type: "ActionExecuted", causation_id: "tap-1", payload: { ok: true, screen_changed: true } } as AnyTrajectoryEvent;
    const sample = [action("fix.xhs.abc", m.get("fix.xhs.abc")!.version), executed, action("fix.xhs.def")];
    const r = recordSkillOutcomes(m, sample, "success", NOW + 1);
    assert.equal(r.length, 2);
    assert.equal(m.usageOf("fix.xhs.abc")!.state, "active");
    assert.equal(m.usageOf("fix.xhs.abc")!.success, 1);
    assert.equal(m.usageOf("fix.xhs.def"), null, "不存在的技能只报错不抛");

    const fail = recordSkillOutcomes(m, sample, "fail", NOW + 2);
    assert.equal(fail[0]!.ok, false);
    assert.equal(m.usageOf("fix.xhs.abc")!.fail, 1);
    assert.equal(m.usageOf("fix.xhs.abc")!.state, "active", "失败不把生效技能降级");

    assert.deepEqual(recordSkillOutcomes(m, events, "aborted", NOW + 3), [], "中止不算在技能头上");
  });
});

test("模型接手后成功，走偏的技能不会晋升；旧版本结果不能计入新版本", () => {
  const manager = SkillManager.open(root());
  const id = "fix.xhs.partial";
  const skill = content();
  skill.steps.push({ primitive: "act.tap", target: { text: "收藏" } });
  manager.apply([{ op: "create", id, content: skill }], { now: NOW, actor: "agent" });
  const first = action(id, manager.get(id)!.version);
  const executed = { type: "ActionExecuted", causation_id: "tap-1", payload: { ok: true, screen_changed: true } } as AnyTrajectoryEvent;
  recordSkillOutcomes(manager, [first, executed, action(null)], "success", NOW + 1);
  assert.equal(manager.usageOf(id)!.state, "candidate");
  assert.equal(manager.usageOf(id)!.fail, 1);
  recordSkillOutcomes(manager, [action(id, "old")], "success", NOW + 2);
  assert.equal(manager.usageOf(id)!.useCount, 1);
});

test("同一运行重复回写只记一次", () => {
  const dir=root();
  const m=SkillManager.open(dir);
  const id="fix.xhs.once";
  m.apply([{op:"create",id,content:content()}],{now:NOW,actor:"agent"});
  const events=[{...action(id,m.get(id)!.version),run_id:"one"},
    {type:"ActionExecuted",causation_id:"tap-1",payload:{ok:true,screen_changed:true}} as AnyTrajectoryEvent];
  recordSkillOutcomes(m,events,"success",NOW+1);
  recordSkillOutcomes(SkillManager.open(dir),events,"success",NOW+2);
  assert.equal(SkillManager.open(dir).usageOf(id)!.success,1);
});


test("设备故障、人工介入以及片段完成后的其他失败不会让技能降级", () => {
  const manager = SkillManager.open(root());
  const id = "fix.xhs.environment";
  manager.apply([{ op: "create", id, content: content() }], { now: NOW });
  const version = manager.get(id)!.version;
  manager.recordOutcome(id, { ok: true, at: NOW, trialVersion: version });
  const executed = {
    type: "ActionExecuted",
    causation_id: "tap-1",
    payload: { ok: true, screen_changed: true },
  } as AnyTrajectoryEvent;
  for (const extra of [
    { type: "TakeoverStarted", payload: {} },
    { type: "AssistanceResolved", payload: { outcome: "cancelled" } },
    { type: "ActionExecuted", payload: { ok: false, error_code: "device_offline" } },
    { type: "ModelCalled", payload: { timed_out: true } },
    { type: "RunFinished", payload: { prelim_failure_tag: "environment" } },
    action(null),
  ])
    recordSkillOutcomes(manager, [action(id, version), executed, extra as AnyTrajectoryEvent], "fail", NOW + 1);
  assert.equal(manager.usageOf(id)?.state, "active");
  assert.equal(manager.usageOf(id)?.fail, 0);
  recordSkillOutcomes(
    manager,
    [action(id, version), { ...executed, payload: { ok: false, error_code: "element_stale" } } as AnyTrajectoryEvent],
    "fail",
    NOW + 2,
  );
  assert.equal(manager.usageOf(id)?.state, "candidate");
});
