import type { AggregateResult, SkillDraft } from "./aggregate.ts";
import {
  BUNDLE_SCHEMA_VERSION,
  MAX_BUNDLE_BYTES,
  canonicalJson,
  shortHash,
  signEd25519,
  type BuiltinBundle,
  type BundleCandidate,
  type Proposal,
} from "./protocol.ts";
import type { ResearchItem } from "./store.ts";

/**
 * 签名反馈包构建（12-15 计划 Task 9–10）。
 *
 * - 只下发候选：跨客户端成功案例提炼的声明式技能（candidate 状态，客户端需离线回放与只读复验后才晋升）；
 * - 失败研究只生成待审提案（E3/E4 规则放宽或训练数据建议），不随包自动放宽守卫；
 * - 包带兼容范围、过期时间、回滚 ID 与 ed25519 签名，内容不变时 bundleId 稳定（幂等）。
 */

export interface BundleBuildConfig {
  bundleKeyId: string;
  bundlePrivateKeyPem: string;
  now: number;
  ttlDays: number;
  proposalTtlDays: number;
  minClientVersion: string;
  maxClientVersion?: string;
  engineMajor: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function skillPayload(skill: SkillDraft): Record<string, unknown> {
  const tail = skill.id.slice(-4);
  return {
    name: `云端候选流程 ${tail}`,
    description: `由 ${skill.installs.length} 个匿名安装的成功样本提炼`,
    app: null,
    notes: `来源：跨客户端成功经验（${skill.installs.length} 个安装）；待离线回放与只读复验`,
    steps: skill.steps,
  };
}

function proposalFromResearch(r: ResearchItem, cfg: BundleBuildConfig, createdAt: string, expiresAt: string): Proposal | null {
  if (!r.proposedKind || r.runIds.length === 0) return null;
  const kind = r.proposedKind;
  return {
    id: `pr-${shortHash(`${r.clusterKey}|${kind}`, 12)}`,
    kind,
    createdAt,
    evidence: {
      runIds: r.runIds.slice(0, 20),
      summary: `跨 ${r.installs} 个匿名安装的失败簇 ${r.clusterKey}，共 ${r.count} 次；${r.suggestion}`,
    },
    trigger:
      kind === "training_data" ? "同类失败跨客户端重复出现，需补充训练/评测样本" : "同类失败跨客户端重复出现，需人工复核规则或知识覆盖",
    state: "pending",
    expiresAt,
  };
}

export function buildBundleFromAggregate(
  aggregate: AggregateResult,
  research: readonly ResearchItem[],
  cfg: BundleBuildConfig,
): BuiltinBundle | null {
  const issuedAt = new Date(cfg.now).toISOString();
  const expiresAt = new Date(cfg.now + cfg.ttlDays * DAY_MS).toISOString();
  const proposalExpiresAt = new Date(cfg.now + cfg.proposalTtlDays * DAY_MS).toISOString();

  const candidates: BundleCandidate[] = [];
  const fixtures: unknown[] = [];
  for (const skill of aggregate.skills) {
    if (skill.status !== "candidate" || skill.sampleEvents.length < 2) continue;
    candidates.push({
      kind: "skill",
      ...(skill.navigation ? { navigation: skill.navigation } : {}),
      id: skill.id,
      payload: skillPayload(skill),
      provenance: "builtin",
      rollbackId: `rb-${shortHash(skill.id, 12)}`,
    });
    for (const events of skill.sampleEvents) {
      fixtures.push({ candidateId: skill.id, appHash: skill.appHash, events, expected: { outcome: "success" } });
    }
  }

  const proposals: Proposal[] = [];
  for (const r of research) {
    const p = proposalFromResearch(r, cfg, issuedAt, proposalExpiresAt);
    if (p && !proposals.some((x) => x.id === p.id)) proposals.push(p);
  }

  if (candidates.length === 0 && proposals.length === 0) return null;

  const compatibility: BuiltinBundle["compatibility"] = {
    minClient: cfg.minClientVersion,
    ...(cfg.maxClientVersion ? { maxClient: cfg.maxClientVersion } : {}),
    engineMajor: cfg.engineMajor,
  };
  const content = {
    candidates,
    proposals: proposals.map(({ createdAt, expiresAt, ...p }) => p),
    fixtures,
    compatibility,
    keyId: cfg.bundleKeyId,
  };
  const bundleId = `bnd-${shortHash(canonicalJson(content), 16)}`;
  // 内容摘要确定版本后，再给每个版本分配独立的撤回范围。
  for (const candidate of candidates) candidate.rollbackId = "rb-" + shortHash(bundleId + ":" + candidate.id, 16);
  const unsigned: Omit<BuiltinBundle, "signature"> = {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    bundleId,
    issuedAt,
    expiresAt,
    keyId: cfg.bundleKeyId,
    compatibility,
    candidates,
    ...(proposals.length > 0 ? { proposals } : {}),
    fixtures,
  };
  const value = signEd25519(cfg.bundlePrivateKeyPem, Buffer.from(canonicalJson(unsigned), "utf8"));
  const bundle: BuiltinBundle = { ...unsigned, signature: { algorithm: "ed25519", value } };
  if (candidates.length > 50 || Buffer.byteLength(JSON.stringify(bundle)) > MAX_BUNDLE_BYTES) throw new Error("反馈包超过限制");
  return bundle;
}
