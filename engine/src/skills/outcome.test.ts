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

function action(skillId: string | null): AnyTrajectoryEvent {
  return {
    type: "ActionRequested",
    payload: {
      primitive: "act.tap",
      channel: "L1",
      args: {},
      target: null,
      via_skill: skillId ? { skill_id: skillId, version: "v-1" } : null,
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
    const r = recordSkillOutcomes(m, events, "success", NOW + 1);
    assert.equal(r.length, 2);
    assert.equal(m.usageOf("fix.xhs.abc")!.state, "active");
    assert.equal(m.usageOf("fix.xhs.abc")!.success, 1);
    assert.equal(m.usageOf("fix.xhs.def"), null, "不存在的技能只报错不抛");

    const fail = recordSkillOutcomes(m, events, "fail", NOW + 2);
    assert.equal(fail[0]!.ok, false);
    assert.equal(m.usageOf("fix.xhs.abc")!.fail, 1);
    assert.equal(m.usageOf("fix.xhs.abc")!.state, "active", "失败不把生效技能降级");

    assert.deepEqual(recordSkillOutcomes(m, events, "aborted", NOW + 3), [], "中止不算在技能头上");
  });
});
