import type { AggregateResult, SkillDraft } from "./aggregate.ts";
import { bundleManifest } from "../../engine/src/feedback/bundle-manifest.ts";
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
  /** 同一内容已有过期版本时，绑定上一版编号，保留独立审核与撤回记录。 */
  renews?: string;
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

/** 按源引擎主版本和应用分发。跨应用研究保留在调试台。 */
export function buildAppBundles(
  aggregate: AggregateResult,
  research: readonly ResearchItem[],
  cfg: Omit<BundleBuildConfig, "engineMajor"> & { engineMajor?: number },
): BuiltinBundle[] {
  const groups = new Map<string, { engineMajor: number; skills: SkillDraft[]; research: ResearchItem[] }>();
  function group(app: string, bucket: string) {
    const engineMajor = Number(bucket.split(".")[0]);
    if (cfg.engineMajor !== undefined && cfg.engineMajor !== engineMajor) return;
    const key = app + "|" + engineMajor;
    if (!groups.has(key)) groups.set(key, { engineMajor, skills: [], research: [] });
    return groups.get(key)!;
  }
  for (const skill of aggregate.skills) group(skill.appHash, skill.group)?.skills.push(skill);
  for (const item of research) {
    if (item.app) group(item.app, item.clusterKey)?.research.push(item);
  }
  const bundles: BuiltinBundle[] = [];
  for (const { engineMajor, skills, research } of groups.values()) {
    const bundle = buildBundleFromAggregate({ skills }, research, { ...cfg, engineMajor });
    if (bundle) bundles.push(bundle);
  }
  return bundles;
}

export function buildBundleFromAggregate(
  aggregate: Pick<AggregateResult, "skills">,
  research: readonly ResearchItem[],
  cfg: BundleBuildConfig,
): BuiltinBundle | null {
  const issuedAt = new Date(cfg.now).toISOString();
  const expiresAt = new Date(cfg.now + cfg.ttlDays * DAY_MS).toISOString();
  const proposalExpiresAt = new Date(cfg.now + cfg.proposalTtlDays * DAY_MS).toISOString();

  const candidates: BundleCandidate[] = [];
  const fixtures: unknown[] = [];
  // 维护者界面按优先级显示，签名正文使用固定顺序，排名变化不能产生新包。
  for (const skill of [...aggregate.skills].sort((a, b) => a.id.localeCompare(b.id))) {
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

  const apps = new Set([...aggregate.skills.map(s => s.appHash), ...research.map(r => r.app)]);
  const app = [...apps][0];
  if (apps.size !== 1 || !app) throw new Error("签名包必须对应单个应用");
  const manifest = bundleManifest(app, candidates, fixtures);

  const compatibility: BuiltinBundle["compatibility"] = {
    minClient: cfg.minClientVersion,
    ...(cfg.maxClientVersion ? { maxClient: cfg.maxClientVersion } : {}),
    engineMajor: cfg.engineMajor,
  };
  const content = {
    ...(cfg.renews ? { renews: cfg.renews } : {}),
    manifest,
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
    manifest,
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
