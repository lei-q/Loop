import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SkillSandbox, type SkillStep, type SkillScript } from "./sandbox.ts";

/**
 * 技能沙箱（契约 §4.3、P2-8）：技能是声明式的宏动作，执行时只拿到「原语」这一项能力——
 * 没有设备、没有文件、没有网络。白名单外的原语一律拒绝，等价于「技能想绕过网关直连设备」。
 */

const script = (steps: SkillStep[]): SkillScript => ({ id: "skill-demo", version: "v-1", steps });

function setup(allowed: string[] = ["act.tap", "act.swipe", "act.back"]) {
  const calls: Array<{ step: SkillStep; via: { skill_id: string; version: string } }> = [];
  const sandbox = new SkillSandbox(async (step, via) => {
    calls.push({ step, via });
    return { ok: true, error: null };
  }, allowed);
  return { calls, sandbox };
}

describe("技能沙箱：能力边界", () => {
  test("按顺序执行宏动作，每一步都带上技能标识（可追溯到页面图）", async () => {
    const { calls, sandbox } = setup();
    const r = await sandbox.run(script([{ primitive: "act.tap", target: { text: "设置" } }, { primitive: "act.back" }]));
    assert.deepEqual([r.ok, r.steps], [true, 2]);
    assert.deepEqual(calls.map((c) => c.step.primitive), ["act.tap", "act.back"]);
    assert.deepEqual(calls[0]!.via, { skill_id: "skill-demo", version: "v-1" }, "每次调用都带技能版本");
  });

  test("白名单外的原语：拒绝，且一次都不执行（技能不能直连设备）", async () => {
    const { calls, sandbox } = setup();
    const r = await sandbox.run(script([{ primitive: "act.tap" }, { primitive: "host.adb" }, { primitive: "act.back" }]));
    assert.equal(r.ok, false);
    assert.match(r.error!, /host\.adb/);
    assert.equal(r.steps, 1, "被执行到的只有允许的那一步");
    assert.deepEqual(calls.map((c) => c.step.primitive), ["act.tap"], "被拒的原语没有到达执行器，后续也不再执行");
  });

  test("设备类的旁路写法同样被拒：observe / shell 都不在白名单", async () => {
    const { calls, sandbox } = setup();
    for (const bad of ["observe", "device.shell", "host.shell"]) {
      const r = await sandbox.run(script([{ primitive: bad }]));
      assert.equal(r.ok, false, bad);
      assert.equal(calls.length, 0, `${bad} 没有到达执行器`);
    }
  });

  test("某一步执行失败：停下，后续步骤不执行", async () => {
    const calls: string[] = [];
    const sandbox = new SkillSandbox(async (step) => {
      calls.push(step.primitive);
      return step.primitive === "act.tap" ? { ok: false, error: "控件不可点" } : { ok: true, error: null };
    }, ["act.tap", "act.back"]);
    const r = await sandbox.run(script([{ primitive: "act.tap" }, { primitive: "act.back" }]));
    assert.deepEqual([r.ok, r.steps], [false, 1]);
    assert.match(r.error!, /控件不可点/);
    assert.deepEqual(calls, ["act.tap"]);
  });

  test("空脚本：成功，零步", async () => {
    const { sandbox } = setup();
    assert.deepEqual(await sandbox.run(script([])), { ok: true, steps: 0 });
  });

  test("白名单为空：任何动作都拒绝（默认不给能力）", async () => {
    const { calls, sandbox } = setup([]);
    const r = await sandbox.run(script([{ primitive: "act.tap" }]));
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0);
  });
});
