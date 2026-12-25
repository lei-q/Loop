import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Proposal } from "../evolution/proposals.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { classify, type GuardInput } from "../governance/guard.ts";
import { PrimitiveManifest } from "../governance/aggregates.ts";
import { CONSTITUTION_RULES, TIER_ORDER, type GuardRule } from "../governance/risk.ts";
import type { EdgeAction } from "../knowledge/page-graph.ts";
import type { KnowledgeChange, KnowledgeStore } from "../knowledge/store.ts";
import { validateSkillContent, type SkillContent } from "../skills/content.ts";
import { appHashOf, canonicalJson } from "./cloud-contract.ts";
import { bundleManifest, type BundleManifest } from "./bundle-manifest.ts";
import { replay as replayFixture } from "./bundle-fixture.ts";
import { replayBuiltinFixtures } from "../evolution/evolver.ts";
import { validNavigation, type NavigationSample } from "./navigation-sample.ts";

/**
 * 签名反馈包（12-15 计划 Task 10，P0：只处理本地合成/维护方签名包，不接真实下发服务）。
 *
 * 安装流程固定为：限制大小 → 校验签名 → 校验 schema 与兼容范围 → 静态安全检查 →
 * 写入候选表（不碰可信知识）→ 离线回放 → 只读复验 → 才允许晋升。
 * 反馈包里的知识/技能只能是参数化页面图、playbook、负向标注或声明式技能；
 * 守卫与安全规则（relax_rule 等）只能作为待审提案展示，绝不随包直接下发。
 */

export const BUNDLE_SCHEMA_VERSION = 1 as const;
export const MAX_BUNDLE_BYTES = 512 * 1024;
export const MAX_BUNDLE_CANDIDATES = 50;
export const BUNDLE_CLOCK_SKEW_MS = 10 * 60 * 1000;

export interface BundleCandidate {
  navigation?: NavigationSample;
  kind: "knowledge" | "skill";
  id: string;
  payload: unknown;
  provenance: "builtin";
  rollbackId: string;
}

export interface BuiltinBundle {
  manifest?: BundleManifest;
  schemaVersion: 1;
  bundleId: string;
  issuedAt: string;
  expiresAt: string;
  keyId: string;
  compatibility: { minClient: string; maxClient?: string; engineMajor: number; apps?: string[] };
  candidates: BundleCandidate[];
  proposals?: Proposal[];
  fixtures: unknown[];
  signature: { algorithm: "ed25519"; value: string };
}

export type BundleRejectCode =
  | "schema_version"
  | "too_large"
  | "field_not_allowed"
  | "bad_id"
  | "bad_timestamp"
  | "expired"
  | "not_yet_valid"
  | "incompatible"
  | "unknown_key"
  | "bad_signature"
  | "bad_candidate"
  | "unknown_primitive"
  | "unverified_action"
  | "r2_action"
  | "unknown_guard_rule";

export type BundleCheck = { ok: true } | { ok: false; code: BundleRejectCode; reason: string };

function reject(code: BundleRejectCode, reason: string): BundleCheck {
  return { ok: false, code, reason };
}

const BUNDLE_ID = /^bnd-[A-Za-z0-9_-]{8,64}$/;
const ROLLBACK_ID = /^rb-[A-Za-z0-9_-]{6,64}$/;
const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

const TOP_FIELDS = new Set(["schemaVersion", "bundleId", "issuedAt", "expiresAt", "keyId", "compatibility", "candidates", "proposals", "fixtures", "signature", "manifest"]);
const COMPAT_FIELDS = new Set(["minClient", "maxClient", "engineMajor", "apps"]);
const CANDIDATE_FIELDS = new Set(["kind", "id", "payload", "provenance", "rollbackId", "navigation"]);
const KNOWLEDGE_FIELDS = new Set(["app", "nodes", "edges", "playbooks", "annotations", "negatives"]);
const GUARD_LIKE = /guard|rule|relax|policy|model|proposal/i;

/** 反馈包里允许出现的动作原语：固定设备原语，不含 host.* / observe / 未知名。 */
const KNOWN_ACTION_PRIMITIVES = new Set([
  "act.tap",
  "act.input",
  "act.clear_input",
  "act.key",
  "act.back",
  "act.home",
  "act.launch",
  "act.swipe",
  "act.wait",
  "act.deeplink",
  "act.force_stop",
]);

/** 没有可识别控件标签时，守卫会判 needs_model；这些原语结构上只做导航/输入，可静态放行。 */
const STRUCTURALLY_SAFE = new Set(["act.swipe", "act.wait", "act.back", "act.home", "act.key", "act.input", "act.clear_input", "act.launch"]);

const PROPOSAL_KINDS = new Set(["relax_rule", "training_data", "builtin_skill"]);
const PROPOSAL_FIELDS = new Set(["id", "kind", "createdAt", "evidence", "trigger", "state", "expiresAt", "decidedBy", "decidedAt", "reason"]);

function keysWithin(value: unknown, allowed: ReadonlySet<string>, path: string): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} 必须是对象`;
  for (const k of Object.keys(value)) if (!allowed.has(k)) return `${path} 含未允许的字段 ${k}`;
  return null;
}

function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmpVersion(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

function signaturePayload(bundle: BuiltinBundle): Buffer {
  const { signature: _s, ...rest } = bundle;
  return Buffer.from(canonicalJson(rest), "utf8");
}

export interface VerifyBundleOptions {
  now: number;
  publicKeys: Record<string, KeyObject | string>;
  clientVersion: string;
  engineMajor: number;
  maxBytes?: number;
}

/** 验签、过期、兼容范围与结构校验（还没做内容安全检查）。 */
export function verifyBuiltinBundle(bundle: BuiltinBundle, opts: VerifyBundleOptions): BundleCheck {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) return reject("schema_version", "反馈包必须是对象");
  if (bundle.schemaVersion !== BUNDLE_SCHEMA_VERSION) return reject("schema_version", `不支持的反馈包版本：${String((bundle as { schemaVersion?: unknown }).schemaVersion)}`);
  const bytes = Buffer.byteLength(JSON.stringify(bundle), "utf8");
  if (bytes > (opts.maxBytes ?? MAX_BUNDLE_BYTES)) return reject("too_large", `反馈包大小 ${bytes} 超过上限`);
  const top = keysWithin(bundle, TOP_FIELDS, "bundle");
  if (top) return reject("field_not_allowed", top);
  const compatErr = keysWithin(bundle.compatibility, COMPAT_FIELDS, "compatibility");
  if (compatErr) return reject("field_not_allowed", compatErr);
  if (typeof bundle.bundleId !== "string" || !BUNDLE_ID.test(bundle.bundleId)) return reject("bad_id", "bundleId 不合法");

  const issued = Date.parse(bundle.issuedAt);
  const expires = Date.parse(bundle.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued) return reject("bad_timestamp", "签发/过期时间不合法");
  if (issued > opts.now + BUNDLE_CLOCK_SKEW_MS) return reject("not_yet_valid", "反馈包尚未到签发时间");
  if (expires <= opts.now) return reject("expired", "反馈包已过期");

  const compat = bundle.compatibility;
  if (!compat || compat.engineMajor !== opts.engineMajor) {
    return reject("incompatible", `引擎主版本不兼容：需要 ${String(compat?.engineMajor)}，当前 ${opts.engineMajor}`);
  }
  const min = cmpVersion(opts.clientVersion, compat.minClient);
  if (min === null || min < 0) return reject("incompatible", `客户端版本 ${opts.clientVersion} 低于最低要求 ${compat.minClient}`);
  if (compat.maxClient !== undefined) {
    const max = cmpVersion(opts.clientVersion, compat.maxClient);
    if (max === null || max > 0) return reject("incompatible", `客户端版本 ${opts.clientVersion} 高于最高兼容 ${compat.maxClient}`);
  }
  if (compat.apps !== undefined && (!Array.isArray(compat.apps) || compat.apps.some((a) => typeof a !== "string" || !APP_ID.test(a)))) {
    return reject("bad_candidate", "compatibility.apps 不合法");
  }

  if (!bundle.signature || bundle.signature.algorithm !== "ed25519" || typeof bundle.signature.value !== "string") {
    return reject("bad_signature", "反馈包缺少 ed25519 签名");
  }
  const key = opts.publicKeys[bundle.keyId];
  if (!key) return reject("unknown_key", `未知签发 key：${bundle.keyId}`);
  try {
    const keyObj = typeof key === "string" ? createPublicKey(key) : key;
    if (!verify(null, signaturePayload(bundle), keyObj, Buffer.from(bundle.signature.value, "base64"))) {
      return reject("bad_signature", "反馈包签名校验失败");
    }
  } catch {
    return reject("bad_signature", "反馈包签名校验失败");
  }
  return { ok: true };
}

function checkAction(action: EdgeAction, app: string | null): BundleCheck {
  if (!action || typeof action !== "object" || typeof action.primitive !== "string") return reject("bad_candidate", "动作缺少原语");
  if (!KNOWN_ACTION_PRIMITIVES.has(action.primitive)) return reject("unknown_primitive", `未知或不允许的原语：${action.primitive}`);
  if (action.args !== undefined && (typeof action.args !== "object" || action.args === null || Array.isArray(action.args))) {
    return reject("bad_candidate", `动作 ${action.primitive} 的 args 必须是对象`);
  }
  const input: GuardInput = {
    primitive: action.primitive,
    channel: null,
    args: (action.args ?? {}) as Record<string, unknown>,
    target: action.target ?? null,
    app,
    activity: null,
    pageTexts: [],
    pageKind: null,
    inputFocused: false,
    targetKey: null,
  };
  const rules: readonly GuardRule[] = CONSTITUTION_RULES;
  const c = classify(input, rules, new PrimitiveManifest());
  if (c.kind === "unauthorized") return reject("unknown_primitive", `未授权原语：${action.primitive}`);
  if (c.kind === "matched") {
    if (TIER_ORDER[c.tier] >= TIER_ORDER["R2"]) {
      return reject("r2_action", `动作 ${action.primitive} 命中 ${c.category}（${c.tier}），反馈包不能直接下发`);
    }
    return { ok: true };
  }
  if (!STRUCTURALLY_SAFE.has(action.primitive)) return reject("unverified_action", `动作 ${action.primitive} 缺少可识别目标，无法静态确认风险`);
  return { ok: true };
}

function checkKnowledgePayload(payload: unknown, apps: readonly string[] | undefined): BundleCheck {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return reject("bad_candidate", "知识候选必须是对象");
  const obj = payload as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (GUARD_LIKE.test(k)) return reject("unknown_guard_rule", `反馈包不能直接下发守卫/安全规则字段：${k}`);
    if (!KNOWLEDGE_FIELDS.has(k)) return reject("field_not_allowed", `知识候选含未允许的字段：${k}`);
  }
  const app = obj["app"];
  if (typeof app !== "string" || !APP_ID.test(app)) return reject("bad_candidate", "知识候选缺少合法 app 包名");
  if (apps && !apps.includes(app)) return reject("incompatible", `反馈包不适用于 app：${app}`);

  const nodes = obj["nodes"];
  const nodeIds = new Set<string>();
  if (nodes !== undefined) {
    if (!Array.isArray(nodes)) return reject("bad_candidate", "nodes 必须是数组");
    for (const n of nodes) {
      if (!n || typeof n !== "object" || typeof (n as { id?: unknown }).id !== "string" || !(n as { id: string }).id) {
        return reject("bad_candidate", "节点缺少 id");
      }
      if ("profiles" in n) return reject("bad_candidate", "下发节点不能自带本地验证记录");
      nodeIds.add((n as { id: string }).id);
    }
  }
  const edges = obj["edges"];
  if (edges !== undefined) {
    if (!Array.isArray(edges)) return reject("bad_candidate", "edges 必须是数组");
    for (const e of edges) {
      if (!e || typeof e !== "object") return reject("bad_candidate", "边必须是对象");
      const edge = e as { id?: unknown; from?: unknown; to?: unknown; action?: EdgeAction };
      if (typeof edge.id !== "string" || typeof edge.from !== "string" || typeof edge.to !== "string") return reject("bad_candidate", "边缺少 id/from/to");
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) return reject("bad_candidate", `边 ${edge.id} 引用了候选里不存在的节点`);
      const r = checkAction(edge.action as EdgeAction, app);
      if (!r.ok) return r;
    }
  }
  const playbooks = obj["playbooks"];
  if (playbooks !== undefined) {
    if (!Array.isArray(playbooks)) return reject("bad_candidate", "playbooks 必须是数组");
    for (const p of playbooks) {
      if (!p || typeof p !== "object") return reject("bad_candidate", "playbook 必须是对象");
      const pb = p as { id?: unknown; app?: unknown; template?: unknown; steps?: unknown; outcomes?: unknown; invalid?: unknown };
      if (typeof pb.id !== "string" || typeof pb.template !== "string" || pb.app !== app) return reject("bad_candidate", "playbook 缺少 id/template 或 app 不一致");
      if (pb.invalid === true) return reject("bad_candidate", "反馈包不能下发已失效的 playbook");
      if (Array.isArray(pb.outcomes) && pb.outcomes.length > 0) return reject("bad_candidate", "反馈包 playbook 不能自带运行结果（候选不带可信计数）");
      if (!Array.isArray(pb.steps) || pb.steps.length === 0) return reject("bad_candidate", "playbook 没有步骤");
      for (const s of pb.steps) {
        if (!s || typeof s !== "object") return reject("bad_candidate", "playbook 步骤必须是对象");
        const step = s as { from?: unknown; to?: unknown; action?: EdgeAction };
        if (typeof step.from !== "string" || typeof step.to !== "string") return reject("bad_candidate", "playbook 步骤缺少 from/to");
        if (!nodeIds.has(step.from) || !nodeIds.has(step.to)) return reject("bad_candidate", `playbook ${pb.id} 引用了候选里不存在的节点`);
        const r = checkAction(step.action as EdgeAction, app);
        if (!r.ok) return r;
      }
    }
  }
  for (const key of ["annotations", "negatives"]) {
    const arr = obj[key];
    if (arr !== undefined && !Array.isArray(arr)) return reject("bad_candidate", `${key} 必须是数组`);
  }
  return { ok: true };
}

/** 静态安全检查：未知原语、R2+ 动作、未知守卫规则、E3/E4 提案只能待审。 */
export function checkBundleSafety(bundle: BuiltinBundle): BundleCheck {
  if (!Array.isArray(bundle.candidates)) return reject("bad_candidate", "candidates 必须是数组");
  if (bundle.candidates.length > MAX_BUNDLE_CANDIDATES) return reject("bad_candidate", `候选数超过上限 ${MAX_BUNDLE_CANDIDATES}`);
  const apps = bundle.compatibility?.apps;
  const ids = new Set<string>();
  for (const [i, c] of bundle.candidates.entries()) {
    const e = keysWithin(c, CANDIDATE_FIELDS, `candidates[${i}]`);
    if (e) return reject("field_not_allowed", e);
    if (c.provenance !== "builtin") return reject("bad_candidate", `candidates[${i}] 来源必须是 builtin`);
    if (typeof c.id !== "string" || !c.id.trim()) return reject("bad_candidate", `candidates[${i}] 缺少 id`);
    if (ids.has(c.id)) return reject("bad_candidate", "候选编号重复");
    ids.add(c.id);
    if (c.navigation !== undefined && (c.kind !== "skill" || !validNavigation(c.navigation))) {
      return reject("bad_candidate", "导航特征或引用类型无效");
    }
    if (typeof c.rollbackId !== "string" || !ROLLBACK_ID.test(c.rollbackId)) return reject("bad_candidate", `candidates[${i}] 的 rollbackId 不合法`);
    if (c.kind === "knowledge") {
      const r = checkKnowledgePayload(c.payload, apps);
      if (!r.ok) return r;
    } else if (c.kind === "skill") {
      const payload = c.payload as SkillContent;
      const err = validateSkillContent(payload);
      if (c.navigation && !err && canonicalJson(payload.steps) !== canonicalJson([{ primitive: "act.tap", target: { text: "搜索" } }])) {
        return reject("bad_candidate", "公共入口的动作与导航条件不符");
      }
      if (err) return reject(/原语/.test(err) ? "unknown_primitive" : "bad_candidate", err);
      if (apps && payload.app && !apps.includes(payload.app)) return reject("incompatible", `反馈包不适用于 app：${payload.app}`);
      for (const s of payload.steps) {
        const r = checkAction({ primitive: s.primitive, args: s.args ?? {}, target: s.target ?? null }, payload.app);
        if (!r.ok) return r;
      }
    } else {
      return reject("bad_candidate", `未知候选类型：${String((c as { kind?: unknown }).kind)}`);
    }
  }
  if (bundle.proposals !== undefined) {
    if (!Array.isArray(bundle.proposals)) return reject("bad_candidate", "proposals 必须是数组");
    for (const [i, p] of bundle.proposals.entries()) {
      const e = keysWithin(p, PROPOSAL_FIELDS, `proposals[${i}]`);
      if (e) return reject("field_not_allowed", e);
      if (!PROPOSAL_KINDS.has(p.kind)) return reject("bad_candidate", `proposals[${i}] 类型不合法`);
      if (p.state !== "pending") return reject("bad_candidate", "反馈包里的提案只能以待审状态出现，不能自带批准/拒绝结论");
      if (!p.evidence || !Array.isArray(p.evidence.runIds) || p.evidence.runIds.length === 0) return reject("bad_candidate", "提案缺少证据");
    }
  }
  if (!Array.isArray(bundle.fixtures)) return reject("bad_candidate", "fixtures 必须是数组");
  if (bundle.manifest !== undefined) {
    const hash = bundle.manifest?.appHash;
    if (typeof hash !== "string" || !/^app-[a-f0-9]{16}$/.test(hash)) return reject("bad_candidate", "清单缺少应用标识");
    const expected = bundleManifest(hash, bundle.candidates, bundle.fixtures);
    if (canonicalJson(bundle.manifest) !== canonicalJson(expected) ||
        expected.dependencies.reduce((n, d) => n + d.fixtures.length, 0) !== bundle.fixtures.length ||
        new Set(bundle.candidates.map(c => c.rollbackId)).size !== ids.size) {
      return reject("bad_candidate", "签名清单中的页面、样本或撤回引用不一致");
    }
    for (const [i, c] of bundle.candidates.entries()) {
      const content = c.payload as SkillContent;
      const indices = expected.dependencies[i]!.fixtures;
      if (c.kind !== "skill" || (content.app && appHashOf(content.app) !== hash) || indices.length < 2 ||
          !indices.every(index => replayFixture(bundle.fixtures[index], hash, content))) {
        return reject("bad_candidate", "候选与签名样本不匹配");
      }
    }
  }
  return { ok: true };
}

export interface InstallBundleContext {
  app?: string;
  store: KnowledgeStore;
  now: number;
  clientVersion: string;
  engineMajor: number;
  publicKeys: Record<string, KeyObject | string>;
  maxBytes?: number;
}

export type InstallBundleResult =
  | { ok: true; installed: string[]; skipped: string[]; proposals: Proposal[] }
  | { ok: false; code: BundleRejectCode; reason: string };

/** 安装反馈包：验签 → 安全 → 写候选表；提案只登记待审，不安装。 */
export function installBuiltinBundle(bundle: BuiltinBundle, ctx: InstallBundleContext): InstallBundleResult {
  const verified = verifyBuiltinBundle(bundle, {
    now: ctx.now,
    publicKeys: ctx.publicKeys,
    clientVersion: ctx.clientVersion,
    engineMajor: ctx.engineMajor,
    ...(ctx.maxBytes !== undefined ? { maxBytes: ctx.maxBytes } : {}),
  });
  if (!verified.ok) return verified;
  const safety = checkBundleSafety(bundle);
  if (!safety.ok) return safety;
  if (ctx.app) {
    const expected = appHashOf(ctx.app);
    const mismatched = bundle.fixtures.some(f => {
      const hash = (f as { appHash?: string })?.appHash;
      return hash !== undefined && hash !== expected;
    });
    if (mismatched || (bundle.manifest && bundle.manifest.appHash !== expected) ||
        (bundle.compatibility.apps && !bundle.compatibility.apps.includes(ctx.app))) {
      return { ok: false, code: "incompatible", reason: "签名包与本地应用分区不匹配" };
    }
  }

  const installedAt = new Date(ctx.now).toISOString();
  const items = bundle.candidates.map((c) => ({
    id: c.id,
    bundleId: bundle.bundleId,
    rollbackId: c.rollbackId,
    kind: c.kind,
    app: c.kind === "knowledge" ? String((c.payload as { app: string }).app) : ((c.payload as SkillContent).app ?? null),
    payload: c.payload,
    installedAt,
  }));
  const proposals = (bundle.proposals ?? []).filter((p) => p.state === "pending");
  const { installed, skipped } = ctx.store.transaction(store => {
    const result = store.installBuiltinCandidates(items, { id: bundle.bundleId, bundle });
    if (proposals.length > 0) store.recordBuiltinProposals(bundle.bundleId, `rb-${bundle.bundleId.slice(4, 18)}`, proposals);
    return result;
  });
  return { ok: true, installed, skipped, proposals };
}

/**
 * 候选晋升：必须先通过离线回放（fixtures 全部与期望一致）与只读复验，才交给知识库晋升。
 * 技能候选晋升时返回技能内容，由调用方登记到技能表（仍从候选开始）。
 */
export function promoteBuiltinCandidate(input: {
  store: KnowledgeStore;
  bundle: BuiltinBundle;
  candidateId: string;
  now: number;
  /** 只读复验（停在提交点之前）是否通过。 */
  revalidated: boolean;
  /** 离线回放裁判：按规则重跑 fixture 事件，返回是否通过。 */
  judge?: (events: readonly AnyTrajectoryEvent[]) => { pass: boolean };
}): { ok: boolean; error?: string; kind?: "knowledge" | "skill"; payload?: unknown } {
  const cand = input.bundle.candidates.find((c) => c.id === input.candidateId);
  if (!cand) return { ok: false, error: `反馈包里没有候选 ${input.candidateId}` };
  const installed = input.store.signedBundle(input.bundle.bundleId);
  if (!installed || canonicalJson(installed) !== canonicalJson(input.bundle) || !input.store.listBuiltinCandidates({bundleId:input.bundle.bundleId,state:"candidate"}).some(c=>c.id===cand.id)) return {ok:false,error:"反馈包与已验签候选不一致"};
  if (Date.parse(input.bundle.expiresAt) <= input.now) return {ok:false,error:"反馈包已过期"};
  if (!input.revalidated) return { ok: false, error: "候选尚未通过只读复验，不能晋升" };
  if (!input.judge) return { ok: false, error: "缺少离线回放裁判，不能晋升" };
  const fixtures = input.bundle.fixtures as ReadonlyArray<{ events: readonly AnyTrajectoryEvent[]; expected: { outcome: "success" | "fail" } }>;
  const replay = replayBuiltinFixtures(fixtures, input.judge);
  if (!replay.ok) return { ok: false, error: `离线回放未通过（${replay.failed}/${replay.total} 条不一致）` };
  return input.store.promoteBuiltinCandidate(input.candidateId, { now: input.now, bundleId: input.bundle.bundleId });
}

/** 回滚一个反馈包：按 rollbackId 精确撤销该包贡献的节点、边、playbook、负向标注与注释。 */
export function rollbackBuiltinBundle(store: KnowledgeStore, rollbackId: string, now: number) {
  return store.rollbackBuiltinBundle(rollbackId, now);
}
