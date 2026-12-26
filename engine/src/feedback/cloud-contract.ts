import { canSamplePages, trafficSource } from "./traffic.ts";
import { appHashOf, NAV_LABELS, privacyText, validProjection } from "./cloud-profile.ts";
import { navigationEvidence, type NavigationFailure, type NavigationSample } from "./navigation-sample.ts";
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import type { FailureCluster } from "../evolution/analyzer.ts";
import type { EvolutionSnapshot, SuccessExperience } from "../evolution/telemetry.ts";
import type { AnyTrajectoryEvent, FailureTag } from "../trajectory/events.ts";
import { deidentifyEvents, residualPii, stripEvidence } from "./deidentify.ts";
import type { ProposalCase } from "./proposal.ts";

export { appHashOf };

/**
 * 云端大回流协议（12-15 计划 Task 8，P0：只做契约与合成数据，不接真实云端）。
 *
 * 出站包分两档：
 * - `aggregate`：只上传统计、失败簇、成功经验摘要；
 * - `samples`：额外上传有限条经过去标识、剥离证据、动作参数化的成功/失败案例。
 * 匿名安装 ID 是随机安装级 ID 的不可逆哈希；app 包名一律换成哈希；样本按安装密钥派生的 sampleId 去重，
 * 密钥本身永不上传。包带 sha256 摘要与可选 ed25519 签名；校验失败的包不能进 outbox。
 */

export const CLOUD_SCHEMA_VERSION = 1 as const;
export const MAX_CLOUD_PACKAGE_BYTES = 256 * 1024;
export const MAX_CLOUD_CASES = 8;
export const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
export const MAX_PACKAGE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const CONSENT_POLICY_VERSION = "2026-12-16";
export const PARAM_PLACEHOLDER = "{{参数}}";

export type FeedbackMode = "off" | "aggregate" | "samples";
export const CLOUD_PLATFORMS = ["darwin", "win32", "linux", "android", "ios"] as const;
export type CloudPlatform = (typeof CLOUD_PLATFORMS)[number];

export interface CloudInstallation {
  anonymousId: string;
  clientVersion: string;
  engineVersion: string;
  platform: CloudPlatform | string;
}

export interface CloudConsent {
  mode: FeedbackMode;
  policyVersion: string;
}

/** 云端案例：在提案用例的基础上补统一的样本事实；动作参数与对象值已参数化。 */
export interface CloudCase extends ProposalCase {
  navigationFailure?: NavigationFailure;
  navigation?: NavigationSample;
  observedDay?: string;
  sampleId: string;
  outcome: "success" | "fail";
  failureTag: FailureTag | null;
  rootOperation: string | null;
  playbookFingerprint: string | null;
  knowledgeVersion: string | null;
}

export interface CloudIntegrity {
  algorithm: "sha256";
  digest: string;
  signature?: { algorithm: "ed25519"; keyId: string; value: string };
}

export interface CloudEvolutionPackage {
  schemaVersion: 1;
  packageId: string;
  installation: CloudInstallation;
  consent: CloudConsent;
  createdAt: string;
  sampleWindow: { from: string; to: string; runCount: number };
  scope: "global" | "app";
  app: { packageHash: string; version: string | null } | null;
  stats: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  successExperiences: SuccessExperience[];
  cases?: CloudCase[];
  integrity: CloudIntegrity;
}

export type CloudIngestResponse =
  | { status: "accepted" | "duplicate"; feedbackId: string }
  | { status: "retryable"; retryAfterSeconds?: number; reason: string }
  | { status: "rejected"; reason: string; code: string };

export interface CloudSigner {
  keyId: string;
  sign(data: Buffer): string;
}

export type CloudRejectCode =
  | "schema_version"
  | "too_large"
  | "field_not_allowed"
  | "forbidden_field"
  | "bad_id"
  | "bad_installation"
  | "bad_consent"
  | "consent_off"
  | "cases_not_allowed"
  | "bad_platform"
  | "bad_timestamp"
  | "clock_skew"
  | "expired"
  | "pii_residual"
  | "bad_app_hash"
  | "bad_case"
  | "bad_digest"
  | "unsigned"
  | "unknown_key"
  | "bad_signature";

export type CloudValidation = { ok: true } | { ok: false; code: CloudRejectCode; reason: string };

export class CloudContractError extends Error {
  readonly code: CloudRejectCode;
  constructor(code: CloudRejectCode, message: string) {
    super(message);
    this.name = "CloudContractError";
    this.code = code;
  }
}

const PACKAGE_ID = /^pkg-[A-Za-z0-9_-]{8,72}$/;
const SAMPLE_ID = /^smp-[0-9a-f]{24}$/;
const ANON_ID = /^anon-[0-9a-f]{16,64}$/;
const APP_HASH = /^app-[0-9a-f]{16}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

const TOP_FIELDS = new Set([
  "schemaVersion",
  "packageId",
  "installation",
  "consent",
  "createdAt",
  "sampleWindow",
  "scope",
  "app",
  "stats",
  "failureClusters",
  "successExperiences",
  "cases",
  "integrity",
]);
const INSTALL_FIELDS = new Set(["anonymousId", "clientVersion", "engineVersion", "platform"]);
const CONSENT_FIELDS = new Set(["mode", "policyVersion"]);
const WINDOW_FIELDS = new Set(["from", "to", "runCount"]);
const APP_FIELDS = new Set(["packageHash", "version"]);
const INTEGRITY_FIELDS = new Set(["algorithm", "digest", "signature"]);
const SIGNATURE_FIELDS = new Set(["algorithm", "keyId", "value"]);
const CASE_FIELDS = new Set(["observedDay", "sampleId", "runId", "events", "expected", "outcome", "failureTag", "rootOperation", "playbookFingerprint", "knowledgeVersion", "navigation", "navigationFailure"]);
const SNAPSHOT_FIELDS = new Set([
  "traffic",
  "navigationCounts",
  "schema",
  "generatedAt",
  "window",
  "runs",
  "success",
  "failure",
  "partial",
  "aborted",
  "byFailureTag",
  "byApp",
  "model",
  "actions",
  "assistance",
  "successExperiences",
]);
const EXPERIENCE_FIELDS = new Set(["key", "app", "playbookId", "runs", "successRate", "modelCallsAvg", "actionCountAvg", "evidenceRunIds"]);
const CLUSTER_FIELDS = new Set(["key", "primary", "secondary", "app", "rootOperation", "count", "apps", "runIds", "firstAt", "lastAt", "excluded"]);
const EVENT_FIELDS = new Set(["event_id", "schema_version", "type", "run_id", "seq", "ts", "scope", "source", "causation_id", "subgoal_id", "payload"]);
const SCOPE_FIELDS = new Set(["kind"]);

/** 任何层级都不允许出现的字段：证据原件、设备/账号标识、密钥与凭据。 */
const FORBIDDEN_KEYS = new Set([
  "frame",
  "tree",
  "pngB64",
  "input_refs",
  "device_id",
  "deviceId",
  "device_serial",
  "serial",
  "imei",
  "android_id",
  "account_id",
  "accountId",
  "api_key",
  "apiKey",
  "secret",
  "token",
  "cookie",
  "password",
  "authorization",
]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /Bearer\s+[A-Za-z0-9._-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const ROOT_OPERATIONS = new Set([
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

/** 规范 JSON：键排序、去掉 undefined；摘要与签名都基于它，避免字段顺序影响。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** 新建安装身份：随机安装级 ID 再做不可逆哈希；secret 留在本地，不上传。 */
export function newInstallation(opts: { secret?: string } = {}): { anonymousId: string; secret: string } {
  const secret = opts.secret ?? randomBytes(32).toString("base64url");
  const anonymousId = `anon-${createHash("sha256").update(`loop-install:${secret}`).digest("hex").slice(0, 24)}`;
  return { anonymousId, secret };
}

/** 样本去重 ID：HMAC(installationSecret, runId + scope + 事件摘要)；secret 不上传。 */
export function sampleIdFor(secret: string, runId: string, scope: "global" | "app", events: readonly AnyTrajectoryEvent[]): string {
  const eventDigest = createHash("sha256").update(JSON.stringify(events)).digest("hex").slice(0, 16);
  const mac = createHmac("sha256", secret).update(`${runId}|${scope}|${eventDigest}`).digest("hex").slice(0, 24);
  return `smp-${mac}`;
}

export function ed25519Signer(keyId: string, privateKey: KeyObject | string | Buffer): CloudSigner {
  const key = typeof privateKey === "string" || Buffer.isBuffer(privateKey) ? createPrivateKey(privateKey) : privateKey;
  return {
    keyId,
    sign: (data) => sign(null, data, key).toString("base64"),
  };
}

function digestBody(body: Omit<CloudEvolutionPackage, "integrity">): string {
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

function packageWithoutIntegrity(pkg: CloudEvolutionPackage): Omit<CloudEvolutionPackage, "integrity"> {
  const { integrity: _i, ...body } = pkg;
  return body;
}

/** 校验摘要与签名（不检查别的规则）。 */
export function verifyCloudIntegrity(
  pkg: CloudEvolutionPackage,
  publicKeys: Record<string, KeyObject | string> = {},
  requireSignature = true,
): CloudValidation {
  if (!pkg || typeof pkg !== "object" || !pkg.integrity || pkg.integrity.algorithm !== "sha256" || typeof pkg.integrity.digest !== "string") {
    return { ok: false, code: "bad_digest", reason: "缺少完整性摘要" };
  }
  const expected = digestBody(packageWithoutIntegrity(pkg));
  if (pkg.integrity.digest !== expected) return { ok: false, code: "bad_digest", reason: "内容摘要与包内容不一致（包被改动过）" };
  const sig = pkg.integrity.signature;
  if (!sig) return requireSignature ? { ok: false, code: "unsigned", reason: "上传包缺少签名" } : { ok: true };
  if (sig.algorithm !== "ed25519" || typeof sig.keyId !== "string" || typeof sig.value !== "string") {
    return { ok: false, code: "bad_signature", reason: "签名格式不支持" };
  }
  const key = publicKeys[sig.keyId];
  if (!key) return { ok: false, code: "unknown_key", reason: `未知签名 key：${sig.keyId}` };
  try {
    const keyObj = typeof key === "string" ? createPrivateKeySafe(key) : key;
    if (!keyObj) return { ok: false, code: "unknown_key", reason: `签名 key 无法读取：${sig.keyId}` };
    const ok = verify(null, Buffer.from(expected, "utf8"), keyObj, Buffer.from(sig.value, "base64"));
    if (!ok) return { ok: false, code: "bad_signature", reason: "签名校验失败" };
    return { ok: true };
  } catch {
    return { ok: false, code: "bad_signature", reason: "签名校验失败" };
  }
}

function createPrivateKeySafe(pem: string): KeyObject | null {
  try {
    // 传进来的是公钥 PEM；createPublicKey 也接受私钥并取出公钥部分
    return createPublicKey(pem);
  } catch {
    return null;
  }
}

export interface CloudSampleInput {
  runId: string;
  events: readonly AnyTrajectoryEvent[];
  outcome: "success" | "fail";
  failureTag?: FailureTag | null;
  rootOperation?: string | null;
  playbookFingerprint?: string | null;
  knowledgeVersion?: string | null;
}

export interface BuildCloudPackageInput {
  packageId?: string;
  createdAt: string;
  installation: CloudInstallation;
  consent: CloudConsent;
  sampleWindow: { from: string; to: string; runCount: number };
  scope: "global" | "app";
  app?: { packageName: string; version: string | null } | null;
  stats: EvolutionSnapshot;
  failureClusters: readonly FailureCluster[];
  successExperiences?: readonly SuccessExperience[];
  cases?: readonly CloudSampleInput[];
  installationSecret: string;
  knowledgeVersion?: string | null;
  signer?: CloudSigner;
}

export function rootOperationOf(events: readonly AnyTrajectoryEvent[]): string | null {
  let found: string | null = null;
  for (const e of events) {
    if (e.type === "ActionRequested" && ROOT_OPERATIONS.has(e.payload.primitive)) found = e.payload.primitive;
  }
  return found;
}

/** 重新投影而非展开本地事件，不复制原始标识、任务、逆操作、模型文本或人工协助。 */
function cloudEvents(events: readonly AnyTrajectoryEvent[]): AnyTrajectoryEvent[] {
  const projected: unknown[] = [];
  for (const e of stripEvidence(deidentifyEvents(events).events)) {
    let payload: unknown;
    switch (e.type) {
      case "RunStarted": payload = { task_text: PARAM_PLACEHOLDER }; break;
      case "ObservationTaken": payload = { package: appHashOf(e.payload.package) }; break;
      case "ModelCalled": payload = { input_summary: "", output: "" }; break;
      case "ActionRequested": {
        const { primitive, target, args } = e.payload;
        const label = target?.text ?? target?.content_desc ?? "";
        payload = { primitive, target: !args.longPress && NAV_LABELS.has(label) ? { text: label } : null,
          args: { ...(args.text !== undefined ? { text: PARAM_PLACEHOLDER } : {}),
            ...(typeof args.x === "number" ? { x: args.x } : {}), ...(typeof args.y === "number" ? { y: args.y } : {}) } };
        break;
      }
      case "ActionExecuted": payload = { ok: e.payload.ok, screen_changed: e.payload.screen_changed }; break;
      case "RunFinished": payload = { outcome: e.payload.outcome }; break;
      default: continue;
    }
    projected.push({ type: e.type, scope: { kind: "user" }, payload });
  }
  return projected as AnyTrajectoryEvent[];
}

export function buildCloudPackage(input: BuildCloudPackageInput): CloudEvolutionPackage {
  if (input.consent.mode === "off") throw new CloudContractError("consent_off", "回流已关闭，不生成云端包");
  if (input.consent.mode !== "aggregate" && input.consent.mode !== "samples") {
    throw new CloudContractError("bad_consent", `未知回流模式：${String(input.consent.mode)}`);
  }
  const installation: CloudInstallation = {
    anonymousId: input.installation.anonymousId,
    clientVersion: input.installation.clientVersion,
    engineVersion: input.installation.engineVersion,
    platform: input.installation.platform,
  };
  const ref = (id: string) => `ref-${createHmac("sha256",input.installationSecret).update(`run:${id}`).digest("hex").slice(0,24)}`;
  const fingerprint = (id: string) => `ref-${createHash("sha256").update(`flow:${id}`).digest("hex").slice(0,24)}`;
  const hashExperience = (x: SuccessExperience): SuccessExperience => ({
    ...x,
    playbookId: x.playbookId ? fingerprint(x.playbookId) : null,
    key: `${appHashOf(x.app)}|${x.playbookId ? fingerprint(x.playbookId) : "none"}`,
    app: appHashOf(x.app),
    evidenceRunIds: x.evidenceRunIds.map(ref),
  });
  const stats: EvolutionSnapshot = {
    ...input.stats,
    byApp: Object.fromEntries(Object.entries(input.stats.byApp).map(([app, row]) => [appHashOf(app), { ...row }])),
    successExperiences: input.stats.successExperiences.map(hashExperience),
  };
  if (input.scope !== "app" || !input.app?.version || input.consent.mode !== "samples") delete stats.navigationCounts;
  const failureClusters: FailureCluster[] = input.failureClusters.map((c) => ({
    ...c,
    key: `${c.primary}|${c.app ? appHashOf(c.app) : "?"}`,
    app: c.app ? appHashOf(c.app) : null,
    apps: c.apps.map(appHashOf),
    runIds: c.runIds.map(ref),
  }));
  const successExperiences: SuccessExperience[] = (input.successExperiences ?? input.stats.successExperiences).map(hashExperience);

  let cases: CloudCase[] | undefined;
  if (input.consent.mode === "samples" && input.cases && input.cases.length > 0) {
    const ordered = input.cases.filter(c => canSamplePages(c.events))
      .sort((a, b) => (a.outcome === b.outcome ? 0 : a.outcome === "fail" ? -1 : 1));
    cases = ordered.slice(0, MAX_CLOUD_CASES).map((c) => {
      const events = cloudEvents(c.events);
      const evidence = navigationEvidence(c.events);
      const finished = c.events.find(e => e.type === "RunFinished");
      return {
        ...(finished?.ts ? { observedDay: finished.ts.slice(0, 10) } : {}),
        ...evidence,
        sampleId: sampleIdFor(input.installationSecret, c.runId, input.scope, events),
        runId: ref(c.runId),
        events,
        expected: { outcome: c.outcome },
        outcome: c.outcome,
        failureTag: c.failureTag ?? null,
        rootOperation: c.rootOperation === undefined ? rootOperationOf(events) : c.rootOperation,
        playbookFingerprint: c.playbookFingerprint ? fingerprint(c.playbookFingerprint) : null,
        knowledgeVersion: c.events.find(e => e.type === "RunStarted")?.payload.knowledge_version ?? c.knowledgeVersion ?? input.knowledgeVersion ?? null,
      };
    });
  }

  const app = input.scope === "app" && input.app ? { packageHash: appHashOf(input.app.packageName), version: input.app.version } : null;
  const sampleIds = cases?.map((c) => c.sampleId) ?? [];
  const packageId =
    input.packageId ??
    `pkg-${createHash("sha256").update(canonicalJson([installation, input.createdAt, input.scope, input.consent, app, stats, failureClusters, sampleIds])).digest("hex").slice(0, 20)}`;

  const body: Omit<CloudEvolutionPackage, "integrity"> = {
    schemaVersion: CLOUD_SCHEMA_VERSION,
    packageId,
    installation,
    consent: { mode: input.consent.mode, policyVersion: input.consent.policyVersion },
    createdAt: input.createdAt,
    sampleWindow: { ...input.sampleWindow },
    scope: input.scope,
    app,
    stats,
    failureClusters,
    successExperiences,
    ...(cases?.length ? { cases } : {}),
  };
  const digest = digestBody(body);
  const signature = input.signer ? { algorithm: "ed25519" as const, keyId: input.signer.keyId, value: input.signer.sign(Buffer.from(digest, "utf8")) } : undefined;
  return { ...body, integrity: { algorithm: "sha256", digest, ...(signature ? { signature } : {}) } };
}

export interface CloudPackageFromTelemetryInput {
  telemetry: import("./telemetry.ts").TelemetryPackage;
  installation: CloudInstallation;
  consent: CloudConsent;
  installationSecret: string;
  signer?: CloudSigner;
  scope?: "global" | "app";
  app?: { packageName: string; version: string | null } | null;
  knowledgeVersion?: string | null;
}

/**
 * 周期脱敏上报包（TelemetryPackage）→ 云端大回流包：
 * 复用已有统计、失败簇与案例事件，补上安装身份、同意模式、签名，并统一参数化/哈希/剥离。
 */
export function buildCloudPackageFromTelemetry(input: CloudPackageFromTelemetryInput): CloudEvolutionPackage {
  const t = input.telemetry;
  const createdAt = t.createdAt;
  const stats = { ...t.stats };
  if (t.navigation && input.app && t.navigation.appHash === appHashOf(input.app.packageName) && t.navigation.version === input.app.version) {
    stats.navigationCounts = t.navigation.counts;
  }
  const cases: CloudSampleInput[] = t.cases.filter(c => {
    const source = trafficSource(c.events);
    return source === "direct" || source === "scheduled";
  }).map((c) => {
    let failureTag: FailureTag | null = null;
    let playbookFingerprint: string | null = null;
    let knowledgeVersion: string | null = null;
    for (const e of c.events) {
      if (e.type === "RunFinished") failureTag = e.payload.prelim_failure_tag ?? null;
      if (e.type === "RunStarted") {
        playbookFingerprint = e.payload.playbook_id ?? null;
        knowledgeVersion = e.payload.knowledge_version ?? null;
      }
    }
    return { runId: c.runId, events: c.events, outcome: c.expected.outcome, failureTag, playbookFingerprint, knowledgeVersion };
  });
  return buildCloudPackage({
    createdAt,
    installation: input.installation,
    consent: input.consent,
    sampleWindow: { from: t.stats.window.from ?? createdAt, to: t.stats.window.to ?? createdAt, runCount: t.stats.runs },
    scope: input.scope ?? "global",
    app: input.app ?? null,
    stats,
    failureClusters: t.failureClusters,
    cases,
    installationSecret: input.installationSecret,
    ...(input.knowledgeVersion !== undefined ? { knowledgeVersion: input.knowledgeVersion } : {}),
    ...(input.signer ? { signer: input.signer } : {}),
  });
}

export interface CloudValidateOptions {
  now: number;
  publicKeys?: Record<string, KeyObject | string>;
  maxBytes?: number;
  requireSignature?: boolean;
}

function reject(code: CloudRejectCode, reason: string): CloudValidation {
  return { ok: false, code, reason };
}

function keysWithin(value: unknown, allowed: ReadonlySet<string>, path: string): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${path} 必须是对象`;
  for (const k of Object.keys(value)) {
    if (!allowed.has(k)) return `${path} 含未允许的字段 ${k}`;
  }
  return null;
}

/** 递归找禁止字段：证据原件、设备/账号标识、密钥。 */
function findForbiddenKey(value: unknown, path: string): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) return `${path}.${k}`;
      const hit = findForbiddenKey(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

/** 出站规则校验：schema、大小、字段 allowlist、匿名 ID、同意模式、时钟、PII 残留、摘要与签名。 */
export function validateCloudPackage(pkg: CloudEvolutionPackage, opts: CloudValidateOptions): CloudValidation {
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return reject("schema_version", "包必须是对象");
  if (pkg.schemaVersion !== CLOUD_SCHEMA_VERSION) return reject("schema_version", `不支持的协议版本：${String((pkg as { schemaVersion?: unknown }).schemaVersion)}`);

  const maxBytes = opts.maxBytes ?? MAX_CLOUD_PACKAGE_BYTES;
  const bytes = Buffer.byteLength(JSON.stringify(pkg), "utf8");
  if (bytes > maxBytes) return reject("too_large", `包大小 ${bytes} 超过上限 ${maxBytes}`);

  const topErr = keysWithin(pkg, TOP_FIELDS, "package");
  if (topErr) return reject("field_not_allowed", topErr);
  if (keysWithin(pkg.installation, INSTALL_FIELDS, "installation")) return reject("field_not_allowed", keysWithin(pkg.installation, INSTALL_FIELDS, "installation")!);
  if (keysWithin(pkg.consent, CONSENT_FIELDS, "consent")) return reject("field_not_allowed", keysWithin(pkg.consent, CONSENT_FIELDS, "consent")!);
  if (keysWithin(pkg.sampleWindow, WINDOW_FIELDS, "sampleWindow")) return reject("field_not_allowed", keysWithin(pkg.sampleWindow, WINDOW_FIELDS, "sampleWindow")!);
  if (pkg.app !== null && pkg.app !== undefined) {
    const e = keysWithin(pkg.app, APP_FIELDS, "app");
    if (e) return reject("field_not_allowed", e);
  }
  if (keysWithin(pkg.integrity, INTEGRITY_FIELDS, "integrity")) return reject("field_not_allowed", keysWithin(pkg.integrity, INTEGRITY_FIELDS, "integrity")!);
  if (pkg.integrity.signature) {
    const e = keysWithin(pkg.integrity.signature, SIGNATURE_FIELDS, "integrity.signature");
    if (e) return reject("field_not_allowed", e);
  }
  if (keysWithin(pkg.stats, SNAPSHOT_FIELDS, "stats")) return reject("field_not_allowed", keysWithin(pkg.stats, SNAPSHOT_FIELDS, "stats")!);
  for (const [i, x] of (pkg.stats?.successExperiences ?? []).entries()) {
    const e = keysWithin(x, EXPERIENCE_FIELDS, `stats.successExperiences[${i}]`);
    if (e) return reject("field_not_allowed", e);
  }
  for (const [i, x] of (pkg.successExperiences ?? []).entries()) {
    const e = keysWithin(x, EXPERIENCE_FIELDS, `successExperiences[${i}]`);
    if (e) return reject("field_not_allowed", e);
  }
  for (const [i, c] of (pkg.failureClusters ?? []).entries()) {
    const e = keysWithin(c, CLUSTER_FIELDS, `failureClusters[${i}]`);
    if (e) return reject("field_not_allowed", e);
  }

  // 安装身份
  if (!pkg.installation || typeof pkg.installation.anonymousId !== "string" || !ANON_ID.test(pkg.installation.anonymousId)) {
    return reject("bad_installation", "匿名安装 ID 必须是哈希后的 anon- 标识");
  }
  if (!VERSION.test(pkg.installation.clientVersion ?? "") || !VERSION.test(pkg.installation.engineVersion ?? "")) {
    return reject("bad_installation", "客户端/引擎版本格式不合法");
  }
  if (!(CLOUD_PLATFORMS as readonly string[]).includes(pkg.installation.platform)) {
    return reject("bad_platform", `未知平台：${String(pkg.installation.platform)}`);
  }

  // 同意模式
  const mode = pkg.consent?.mode;
  if (mode !== "off" && mode !== "aggregate" && mode !== "samples") return reject("bad_consent", `未知回流模式：${String(mode)}`);
  if (mode === "off") return reject("consent_off", "回流已关闭，不应出站");
  if (typeof pkg.consent.policyVersion !== "string" || !pkg.consent.policyVersion.trim()) return reject("bad_consent", "缺少同意策略版本");
  if (mode === "aggregate" && pkg.cases && pkg.cases.length > 0) return reject("cases_not_allowed", "aggregate 模式不能带单条案例");

  if (typeof pkg.packageId !== "string" || !PACKAGE_ID.test(pkg.packageId)) return reject("bad_id", "packageId 不合法");

  // 时间窗与时钟
  const created = Date.parse(pkg.createdAt);
  if (!Number.isFinite(created)) return reject("bad_timestamp", "createdAt 不是合法时间");
  if (created > opts.now + MAX_CLOCK_SKEW_MS) return reject("clock_skew", "createdAt 明显晚于当前时间");
  if (opts.now - created > MAX_PACKAGE_AGE_MS) return reject("expired", "包已超过保留期");
  const from = Date.parse(pkg.sampleWindow?.from ?? "");
  const to = Date.parse(pkg.sampleWindow?.to ?? "");
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return reject("bad_timestamp", "sampleWindow 不合法");
  if (to > created + MAX_CLOCK_SKEW_MS) return reject("clock_skew", "sampleWindow 结束时间晚于打包时间");
  if (!Number.isInteger(pkg.sampleWindow.runCount) || pkg.sampleWindow.runCount < 0) return reject("bad_timestamp", "sampleWindow.runCount 不合法");

  // 作用域与 app 哈希
  if (pkg.scope !== "global" && pkg.scope !== "app") return reject("field_not_allowed", "scope 只能是 global 或 app");
  if (pkg.scope === "app") {
    if (!pkg.app || !APP_HASH.test(pkg.app.packageHash)) return reject("bad_app_hash", "app 作用域缺少合法的包名哈希");
  } else if (pkg.app !== null && pkg.app !== undefined) {
    return reject("field_not_allowed", "global 作用域的 app 必须为 null");
  }
  for (const key of Object.keys(pkg.stats?.byApp ?? {})) {
    if (!APP_HASH.test(key)) return reject("bad_app_hash", `byApp 含未哈希的 app：${key}`);
  }
  for (const x of pkg.stats?.successExperiences ?? []) {
    if (!APP_HASH.test(x.app ?? "")) return reject("bad_app_hash", "成功经验含未哈希的 app");
  }
  for (const x of pkg.successExperiences ?? []) {
    if (!APP_HASH.test(x.app ?? "")) return reject("bad_app_hash", "成功经验含未哈希的 app");
  }
  for (const c of pkg.failureClusters ?? []) {
    if (c.app !== null && !APP_HASH.test(c.app)) return reject("bad_app_hash", "失败簇含未哈希的 app");
    if (c.apps.some((a) => !APP_HASH.test(a))) return reject("bad_app_hash", "失败簇含未哈希的 app");
  }

  // 禁止字段（证据原件、设备/账号标识、密钥）
  const forbidden = findForbiddenKey(pkg, "package");
  if (forbidden) return reject("forbidden_field", `包里出现了禁止字段：${forbidden}`);

  // 案例
  if (pkg.cases !== undefined) {
    if (mode !== "samples") return reject("cases_not_allowed", "只有 samples 模式才能带案例");
    if (!Array.isArray(pkg.cases)) return reject("bad_case", "cases 必须是数组");
    if (pkg.cases.length > MAX_CLOUD_CASES) return reject("bad_case", `案例数超过上限 ${MAX_CLOUD_CASES}`);
    const seen = new Set<string>();
    for (const [i, c] of pkg.cases.entries()) {
      const e = keysWithin(c, CASE_FIELDS, `cases[${i}]`);
      if (e) return reject("field_not_allowed", e);
      if (typeof c.sampleId !== "string" || !SAMPLE_ID.test(c.sampleId)) return reject("bad_case", `cases[${i}] 的 sampleId 不合法`);
      if (seen.has(c.sampleId)) return reject("bad_case", `案例 sampleId 重复：${c.sampleId}`);
      seen.add(c.sampleId);
      if (c.outcome !== "success" && c.outcome !== "fail") return reject("bad_case", `cases[${i}] 的 outcome 不合法`);
      if (!c.expected || c.expected.outcome !== c.outcome) return reject("bad_case", `cases[${i}] 的 expected.outcome 与 outcome 不一致`);
      if (!Array.isArray(c.events)) return reject("bad_case", `cases[${i}] 的 events 必须是数组`);
      for (const ev of c.events) {
        const evErr = keysWithin(ev, EVENT_FIELDS, `cases[${i}].events`);
        if (evErr) return reject("field_not_allowed", evErr);
        const scopeErr = keysWithin(ev.scope, SCOPE_FIELDS, `cases[${i}].scope`);
        if (scopeErr) return reject("field_not_allowed", scopeErr);
        if (ev.type === "ObservationTaken" && ("frame" in ev.payload || "tree" in ev.payload)) {
          return reject("forbidden_field", "案例里不能带截图或控件树");
        }
        if (ev.type === "ModelCalled" && "input_refs" in ev.payload) {
          return reject("forbidden_field", "案例里不能带模型输入原件引用");
        }
        if (ev.type === "ActionRequested") {
          const args = (ev.payload?.args ?? {}) as Record<string, unknown>;
          for (const [k, v] of Object.entries(args)) {
            if (typeof v === "string" && v !== PARAM_PLACEHOLDER && k !== "key" && !/^app-[0-9a-f]{16}$/.test(v)) {
              return reject("bad_case", `案例动作参数未参数化：${k}`);
            }
          }
        }
      }
    }
  }

  // PII 残留与密钥
  const serialized = privacyText(pkg);
  const residual = residualPii(serialized);
  if (residual.length > 0) return reject("pii_residual", `去标识后仍有个人信息：${residual.join("、")}`);
  for (const re of SECRET_PATTERNS) {
    if (re.test(serialized)) return reject("pii_residual", "包中疑似包含密钥或凭据");
  }

  const checked = verifyCloudIntegrity(pkg, opts.publicKeys ?? {}, opts.requireSignature ?? true);
  if (!checked.ok) return checked;
  return validProjection(pkg) ? checked : reject("field_not_allowed", "包含未授权的样本字段或统计值");
}
