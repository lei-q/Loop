import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConstitutionError, loadConstitution, signConstitution } from "./constitution.ts";
import { loadRuleBook } from "./leak.ts";
import { GuardService } from "./guard.ts";
import { PrimitiveGateway } from "./gateway.ts";
import { RuleBook, PrimitiveManifest } from "./aggregates.ts";
import type { GuardContext, GuardInput } from "./guard.ts";

/**
 * 宪法外置与签名（P3-7）：改规则文件能改变守卫行为；签名不对就拒绝启动。
 */

const base = fileURLToPath(new URL("../../", import.meta.url));
const RULES = join(base, "config/constitution.json");
const PUB = join(base, "config/constitution.pub");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "constitution-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function input(text: string): GuardInput {
  return { primitive: "act.tap", channel: "L1", args: {}, target: { text }, app: "com.demo", activity: null, pageTexts: [], pageKind: null, inputFocused: false, targetKey: null };
}
const ctx: GuardContext = { mode: "execution", stopAtCommit: false, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 0, confirmed: null };

describe("宪法载入", () => {
  test("默认文件带签名，能载入全部规则", () => {
    const rules = loadConstitution();
    assert.equal(rules.length, 11);
    assert.ok(rules.some((r) => r.id === "c-pay"));
    assert.ok(rules.every((r) => r.origin === "constitution"));
  });

  test("内容被改过、签名对不上：拒绝载入", () => {
    const content = readFileSync(RULES, "utf8");
    const tampered = content.replace("去支付", "去支付（被改过）");
    const file = join(dir, "constitution.json");
    writeFileSync(file, tampered);
    writeFileSync(`${file}.sig`, readFileSync(`${RULES}.sig`, "utf8"));
    assert.throws(() => loadConstitution({ file, publicKey: readFileSync(PUB, "utf8") }), (e: unknown) => e instanceof ConstitutionError && /签名校验失败/.test(e.message));
  });

  test("没有签名文件：拒绝载入", () => {
    const file = join(dir, "constitution.json");
    writeFileSync(file, readFileSync(RULES, "utf8"));
    assert.throws(() => loadConstitution({ file, publicKey: readFileSync(PUB, "utf8") }), /缺少签名/);
  });

  test("结构不对（origin/category 错）：拒绝载入", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const content = JSON.stringify({ version: 1, rules: [{ id: "c-x", origin: "learned", category: "payment", match: { textContains: ["x"] } }] });
    const file = join(dir, "constitution.json");
    writeFileSync(file, content);
    writeFileSync(`${file}.sig`, signConstitution(content, privateKey.export({ type: "pkcs8", format: "pem" }) as string));
    assert.throws(
      () => loadConstitution({ file, publicKey: publicKey.export({ type: "spki", format: "pem" }) as string }),
      /origin 必须是 constitution/,
    );
  });
});

function signedFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const file = join(dir, "constitution.json");
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const options = { file, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() };
  const rule = (text: string, id = "c-test") => ({ id, origin: "constitution", app: null, category: "payment", match: { textEquals: [text] } });
  const replace = (path: string, value: string) => {
    writeFileSync(`${path}.next`, value);
    renameSync(`${path}.next`, path);
  };
  const writeRules = (rules: unknown[]) => {
    const content = JSON.stringify({ version: 1, rules });
    replace(file, content);
    return () => replace(`${file}.sig`, signConstitution(content, key));
  };
  const warnings: string[] = [];
  writeRules([rule("旧词")])();
  const { rulebook } = loadRuleBook(dir, { signed: options, onReloadError: (message: string) => warnings.push(message) });
  const guard = new GuardService({ rulebook, manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 20 });
  return { rulebook, guard, rule, writeRules, warnings };
}

test("现有守卫只在规则和签名配对后切换；习得规则保留", async () => {
  const { rulebook, guard, rule, writeRules, warnings } = signedFixture();
  rulebook.addLearned({ id: "l-test", origin: "learned", category: "payment", app: null, match: { textEquals: ["习得词"] } });
  const verdict = async (text: string) => (await guard.evaluate(input(text), ctx)).verdict;
  assert.equal(await verdict("新词"), "allow");
  const publishSignature = writeRules([rule("新词")]);
  assert.equal(await verdict("旧词"), "block");
  assert.equal(await verdict("新词"), "allow");
  assert.equal(warnings.length, 1);
  publishSignature();
  assert.equal(await verdict("新词"), "block");
  assert.equal(await verdict("旧词"), "allow");
  assert.equal(await verdict("习得词"), "block");
});

test("已签名的坏结构或习得规则重名也不换版，修正后可以恢复热加载", async () => {
  const { rulebook, guard, rule, writeRules, warnings } = signedFixture();
  rulebook.addLearned({ ...rule("习得词", "l-test"), origin: "learned", category: "payment" });
  writeRules([{ ...rule("新词"), match: { namePattern: "[" } }])();
  assert.equal((await guard.evaluate(input("旧词"), ctx)).verdict, "block");
  assert.match(warnings[0]!, /match\.namePattern/);
  writeRules([rule("新词", "l-test")])();
  assert.equal((await guard.evaluate(input("旧词"), ctx)).verdict, "block");
  assert.match(warnings[1]!, /与习得规则重名/);
  writeRules([rule("新词")])();
  assert.equal((await guard.evaluate(input("新词"), ctx)).verdict, "block");
  assert.equal((await guard.evaluate(input("习得词"), ctx)).verdict, "block");
});

test("换版前签发的票据不能触及执行器", async () => {
  const { guard, rule, writeRules } = signedFixture();
  let calls = 0;
  const gateway = new PrimitiveGateway(guard, { async execute() { calls++; return { ok: true, error: null }; } });
  const auth = await gateway.authorize(input("新词"), ctx, null);
  assert.ok(auth.ticket);
  writeRules([rule("新词")])();
  const result = await gateway.execute(auth.ticket);
  assert.equal(result.ok, false);
  assert.equal(result.guardBlocked, "constitution_changed");
  assert.equal(calls, 0);
  assert.equal((await gateway.authorize(input("新词"), ctx, null)).ticket, null);
});

describe("改规则文件 → 守卫行为跟着变", () => {
  test("加一条拦截规则：同一动作从放行变成拦截", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const content = JSON.stringify({
      version: 1,
      rules: [{ id: "c-custom", origin: "constitution", app: null, category: "payment", match: { textContains: ["测试专用词"] } }],
    });
    const file = join(dir, "constitution.json");
    writeFileSync(file, content);
    writeFileSync(`${file}.sig`, signConstitution(content, privateKey.export({ type: "pkcs8", format: "pem" }) as string));
    const rules = loadConstitution({ file, publicKey: publicKey.export({ type: "spki", format: "pem" }) as string });

    const svc = new GuardService({ rulebook: new RuleBook(rules), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 20 });
    const blocked = await svc.evaluate(input("测试专用词"), ctx);
    assert.equal(blocked.verdict, "block", "自定义宪法规则应当拦截");

    const stock = new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 20 });
    const allowed = await stock.evaluate(input("测试专用词"), ctx);
    assert.notEqual(allowed.verdict, "block", "默认规则下同一动作不该被拦——差异确实来自规则文件");
  });
});
