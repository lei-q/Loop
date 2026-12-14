import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SkillRegistry } from "./skill-port.ts";
import { SkillSandbox } from "./sandbox.ts";
import { BUILTINS, BuiltinVerifier, builtinPackage } from "./builtin.ts";

/**
 * 内置技能（P2-9）：登记 → 验签 → 沙箱执行，端到端一条只读路径。
 * 签名只防改动：内容、版本、来源任何一处被改，验签都不过。
 */

const skill = BUILTINS[0]!;
const verifier = new BuiltinVerifier();

describe("内置技能：验签", () => {
  test("正常发布的内置包：验签通过", () => {
    assert.equal(verifier.verify(builtinPackage(skill)), true);
  });

  test("内容被改：验签不过", () => {
    const pkg = { ...builtinPackage(skill), content: JSON.stringify([{ primitive: "act.tap", target: { text: "删除" } }]) };
    assert.equal(verifier.verify({ ...pkg, version: pkg.version }), false);
  });

  test("版本与内容对不上、签名被换、来源不是内置：都不过", () => {
    const p = builtinPackage(skill);
    assert.equal(verifier.verify({ ...p, version: "v-不存在" }), false);
    assert.equal(verifier.verify({ ...p, signature: "builtin:0000000000000000" }), false);
    assert.equal(verifier.verify({ ...p, source: "third_party" }), false);
  });

  test("没随包发布过的 id：不过", () => {
    const p = builtinPackage(skill);
    assert.equal(verifier.verify({ ...p, id: "xhs.unknown" }), false);
  });
});

describe("内置技能：登记到执行", () => {
  test("登记 → 启用 → 沙箱跑完 4 步，每步带技能标识", async () => {
    const reg = new SkillRegistry(verifier);
    const pkg = builtinPackage(skill);
    await reg.install(pkg);
    await reg.enable(pkg.id, pkg.version);
    const [entry] = await reg.list();
    assert.equal(entry!.activeVersion, pkg.version);

    const calls: Array<{ primitive: string; via: { skill_id: string; version: string } }> = [];
    const sandbox = new SkillSandbox(async (step, via) => {
      calls.push({ primitive: step.primitive, via });
      return { ok: true, error: null };
    }, ["act.tap"]);

    const r = await sandbox.run({ id: pkg.id, version: pkg.version, steps: skill.steps });
    assert.deepEqual([r.ok, r.steps], [true, 4]);
    assert.deepEqual(calls.map((c) => c.via.skill_id), Array(4).fill(pkg.id));
    assert.equal(calls.every((c) => c.via.version === pkg.version), true);
  });

  test("被改过的包进不了登记表", async () => {
    const reg = new SkillRegistry(verifier);
    const pkg = builtinPackage(skill);
    await assert.rejects(() => reg.install({ ...pkg, content: "[]" }), /拒绝安装/);
    assert.deepEqual(await reg.list(), []);
  });
});
