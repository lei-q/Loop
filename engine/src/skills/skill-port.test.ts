import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SkillError, SkillRegistry, contentVersion, type SkillPackage, type SignatureVerifier } from "./skill-port.ts";

/**
 * 技能端口（契约 §4.3、P2-7）：登记、验签、版本不可变、生效 / 回滚。
 * 宿主只经这个端口列技能、装候选、启用/禁用/回滚；沙箱与执行留到 P2-8。
 */

/** 假签名：内容与签名都合法才通过；篡改内容会让签名对不上。 */
class FakeVerifier implements SignatureVerifier {
  readonly revoked = new Set<string>();
  verify(pkg: SkillPackage): boolean {
    return !this.revoked.has(pkg.id) && pkg.signature === `sig:${pkg.content}`;
  }
}

function pkg(content: string, over: Partial<SkillPackage> = {}): SkillPackage {
  return { id: "skill-demo", version: contentVersion(content), source: "third_party", content, signature: `sig:${content}`, ...over };
}

function setup() {
  const verifier = new FakeVerifier();
  return { verifier, reg: new SkillRegistry(verifier) };
}

describe("技能端口：登记与验签", () => {
  test("合法技能登记为候选：不自动生效", async () => {
    const { reg } = setup();
    const p = pkg("print('hello')");
    assert.deepEqual(await reg.install(p), { id: p.id, version: p.version });
    const [entry] = await reg.list();
    assert.equal(entry!.id, "skill-demo");
    assert.deepEqual(entry!.versions, [p.version]);
    assert.equal(entry!.activeVersion, null, "新装的技能是候选，不自动生效");
  });

  test("内容被改过（版本对不上内容）：拒绝，且什么都不登记", async () => {
    const { reg } = setup();
    const p = pkg("print('hello')", { version: "v1" });
    await assert.rejects(() => reg.install(p), (e: unknown) => e instanceof SkillError && e.code === "content_tampered");
    assert.deepEqual(await reg.list(), []);
  });

  test("签名不对：拒绝，且什么都不登记", async () => {
    const { reg } = setup();
    const p = pkg("print('x')", { signature: "sig:别的" });
    await assert.rejects(() => reg.install(p), (e: unknown) => e instanceof SkillError && e.code === "bad_signature");
    assert.deepEqual(await reg.list(), []);
  });

  test("同一版本重复安装：幂等，不产生第二条", async () => {
    const { reg } = setup();
    const p = pkg("print('hello')");
    await reg.install(p);
    await reg.install(p);
    const [entry] = await reg.list();
    assert.deepEqual(entry!.versions, [p.version]);
  });

  test("被撤销的签名：拒绝", async () => {
    const { reg, verifier } = setup();
    verifier.revoked.add("skill-demo");
    await assert.rejects(() => reg.install(pkg("print('x')")), (e: unknown) => e instanceof SkillError && e.code === "bad_signature");
  });
});

describe("技能端口：生效与回滚", () => {
  test("启用后只有一个生效版本；回滚到旧版本；禁用后没有生效版本", async () => {
    const { reg } = setup();
    const v1 = pkg("print(1)");
    const v2 = pkg("print(2)");
    await reg.install(v1);
    await reg.install(v2);

    await reg.enable(v1.id, v1.version);
    assert.equal((await reg.list())[0]!.activeVersion, v1.version);

    await reg.enable(v2.id, v2.version);
    assert.equal((await reg.list())[0]!.activeVersion, v2.version, "同一时刻只有一个生效版本");

    await reg.rollback(v2.id, v1.version);
    assert.equal((await reg.list())[0]!.activeVersion, v1.version);

    await reg.disable(v1.id);
    assert.equal((await reg.list())[0]!.activeVersion, null);
  });

  test("启用没登记过的版本、或没登记过的技能：拒绝", async () => {
    const { reg } = setup();
    const p = pkg("print(1)");
    await reg.install(p);
    await assert.rejects(() => reg.enable(p.id, "v-不存在"), (e: unknown) => e instanceof SkillError && e.code === "unknown_version");
    await assert.rejects(() => reg.enable("skill-不存在", p.version), (e: unknown) => e instanceof SkillError && e.code === "unknown_skill");
  });

  test("禁用不存在的技能：拒绝；禁用已禁用的：幂等", async () => {
    const { reg } = setup();
    await assert.rejects(() => reg.disable("skill-不存在"), (e: unknown) => e instanceof SkillError && e.code === "unknown_skill");
    const p = pkg("print(1)");
    await reg.install(p);
    await reg.enable(p.id, p.version);
    await reg.disable(p.id);
    await reg.disable(p.id);
    assert.equal((await reg.list())[0]!.activeVersion, null);
  });
});
