/**
 * 在真机上跑一个内置技能：登记 → 验签 → 启用 → 沙箱执行（每步都经原语网关与守卫）。
 * 用法：node scripts/run-skill.ts <序列号> <技能 id>
 *
 * 这是 P2-9 的端到端验证：证明「内置技能 → 登记表 → 沙箱 → 网关 → 设备」整条路是通的，
 * 而已有的 run-task 走的是「模型/playbook」那条路，两条互不影响。
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { PrimitiveManifest, RuleBook } from "../src/governance/aggregates.ts";
import { GuardService, type GuardContext, type GuardInput } from "../src/governance/guard.ts";
import { PrimitiveGateway } from "../src/governance/gateway.ts";
import { BUILTINS, BuiltinVerifier, builtinPackage } from "../src/skills/builtin.ts";
import { SkillSandbox } from "../src/skills/sandbox.ts";
import { SkillRegistry } from "../src/skills/skill-port.ts";

const [serial, skillId] = process.argv.slice(2);
if (!serial || !skillId) {
  console.error("用法：node scripts/run-skill.ts <序列号> <技能 id>");
  process.exit(1);
}
const skill = BUILTINS.find((b) => b.id === skillId);
if (!skill) {
  console.error(`没有这个内置技能：${skillId}。可用：${BUILTINS.map((b) => b.id).join("、")}`);
  process.exit(1);
}

// 1. 登记 + 验签 + 启用
const registry = new SkillRegistry(new BuiltinVerifier());
const pkg = builtinPackage(skill);
await registry.install(pkg);
await registry.enable(pkg.id, pkg.version);
const [entry] = await registry.list();
console.log(`【技能】${pkg.id} ${pkg.version} 已登记并启用（${entry?.activeVersion === pkg.version ? "生效" : "未生效"}）`);

// 2. 沙箱：唯一能力是经网关发一个原语
const device = new AdbDevice(new ExecAdbRunner(serial), { screenshots: true, unicodeInput: "none", settleMs: 1200 });
const gateway = new PrimitiveGateway(new GuardService({ rulebook: new RuleBook(), manifest: new PrimitiveManifest(), judge: null, judgeTimeoutMs: 1000 }), device);
const ctx: GuardContext = { mode: "execution", stopAtCommit: true, autonomy: null, hasInverse: false, subgoalRequiresSocial: false, socialQuotaRemaining: 0 };

const sandbox = new SkillSandbox(async (step, via) => {
  const obs = await device.observe();
  const input: GuardInput = {
    primitive: step.primitive,
    channel: step.target ? "L1" : "L0",
    args: step.args ?? {},
    target: step.target ?? null,
    app: obs.package,
    activity: obs.activity,
    pageTexts: obs.texts,
    pageKind: obs.pageKind,
    inputFocused: obs.inputFocused,
    targetKey: null,
  };
  const auth = await gateway.authorize(input, ctx, null);
  if (!auth.ticket) return { ok: false, error: `守卫拒绝：${auth.decision.reason ?? auth.decision.verdict}` };
  const r = await gateway.execute(auth.ticket);
  const what = step.target?.text ?? step.target?.content_desc ?? step.primitive;
  console.log(`  ${r.ok ? "✓" : "✗"} ${what}${r.ok ? "" : `：${r.error ?? "原因未知"}`}（技能 ${via.skill_id}@${via.version}）`);
  await new Promise((done) => setTimeout(done, 800));
  return { ok: r.ok, error: r.error };
}, ["act.tap"]);

const result = await sandbox.run({ id: pkg.id, version: pkg.version, steps: skill.steps });
console.log(`【结果】${result.ok ? "通过" : "失败"}，执行 ${result.steps}/${skill.steps.length} 步${result.error ? `：${result.error}` : ""}`);
process.exit(result.ok ? 0 : 1);
