import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

/**
 * 云端大回流的服务端协议类型与密码学工具（12-15 计划 Task 8–9，P0 本地服务）。
 *
 * 与引擎侧 `engine/src/feedback/cloud-contract.ts`、`builtin-bundle.ts` 结构兼容，
 * 但服务端独立实现校验与签名，不把客户端校验当成信任依据。
 */

export const PROTOCOL_VERSION = "1";
export const SCHEMA_VERSION = 1 as const;
export const BUNDLE_SCHEMA_VERSION = 1 as const;
export const MAX_PACKAGE_BYTES = 256 * 1024;
export const MAX_BUNDLE_BYTES = 512 * 1024;
export const MAX_CASES = 8;
export const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
export const MAX_PACKAGE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type FeedbackMode = "off" | "aggregate" | "samples";

export interface FailureCluster {
  key: string;
  primary: string;
  secondary: string | null;
  app: string | null;
  rootOperation: string | null;
  count: number;
  apps: string[];
  runIds: string[];
  firstAt: string;
  lastAt: string;
  excluded: number;
}

export interface SuccessExperience {
  key: string;
  app: string;
  playbookId: string | null;
  runs: number;
  successRate: number;
  modelCallsAvg: number;
  actionCountAvg: number;
  evidenceRunIds: string[];
}

export interface EvolutionSnapshot {
  navigationCounts?: import("../../engine/src/feedback/navigation-counts.ts").NavigationCount[];
  traffic?: import("../../engine/src/feedback/traffic.ts").Traffic;
  schema: 1;
  generatedAt: string;
  window: { from: string | null; to: string | null };
  runs: number;
  success: number;
  failure: number;
  partial: number;
  aborted: number;
  byFailureTag: Record<string, number>;
  byApp: Record<string, { runs: number; success: number; failure: number }>;
  model: { calls: number; timeouts: number; cost: number };
  actions: { total: number; failed: number; guardBlocks: number; changed: number };
  assistance: { security: number; knowledge: number; clarify: number };
  successExperiences: SuccessExperience[];
}

export interface CloudCase {
  navigationFailure?: import("../../engine/src/feedback/navigation-sample.ts").NavigationFailure;
  navigation?: import("../../engine/src/feedback/navigation-sample.ts").NavigationSample;
  observedDay?: string;
  sampleId: string;
  runId: string;
  events: unknown[];
  expected: { outcome: "success" | "fail" };
  outcome: "success" | "fail";
  failureTag: string | null;
  rootOperation: string | null;
  playbookFingerprint: string | null;
  knowledgeVersion: string | null;
}

export interface CloudEvolutionPackage {
  schemaVersion: 1;
  packageId: string;
  installation: { anonymousId: string; clientVersion: string; engineVersion: string; platform: string };
  consent: { mode: FeedbackMode; policyVersion: string };
  createdAt: string;
  sampleWindow: { from: string; to: string; runCount: number };
  scope: "global" | "app";
  app: { packageHash: string; version: string | null } | null;
  stats: EvolutionSnapshot;
  failureClusters: FailureCluster[];
  successExperiences: SuccessExperience[];
  cases?: CloudCase[];
  integrity: { algorithm: "sha256"; digest: string; signature?: { algorithm: "ed25519"; keyId: string; value: string } };
}

export type CloudIngestResponse =
  | { status: "accepted" | "duplicate"; feedbackId: string }
  | { status: "retryable"; retryAfterSeconds?: number; reason: string }
  | { status: "rejected"; reason: string; code: string };

export interface BundleCandidate {
  navigation?: import("../../engine/src/feedback/navigation-sample.ts").NavigationSample;
  kind: "knowledge" | "skill";
  id: string;
  payload: unknown;
  provenance: "builtin";
  rollbackId: string;
}

export interface Proposal {
  id: string;
  kind: "relax_rule" | "training_data" | "builtin_skill";
  createdAt: string;
  evidence: { runIds: string[]; summary: string };
  trigger: string;
  state: "pending" | "approved" | "rejected" | "expired";
  expiresAt: string;
}

export interface BuiltinBundle {
  manifest?: import("../../engine/src/feedback/bundle-manifest.ts").BundleManifest;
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

/** 规范 JSON：键排序、去掉 undefined；摘要与签名都基于它。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function shortHash(text: string, len = 12): string {
  return sha256Hex(text).slice(0, len);
}

export function appHashOf(app: string): string {
  return `app-${shortHash(`app:${app}`, 16)}`;
}

export function packageDigest(pkg: CloudEvolutionPackage): string {
  const { integrity: _i, ...body } = pkg;
  return sha256Hex(canonicalJson(body));
}

export function verifyEd25519(publicKeyPem: string, data: Buffer, signatureBase64: string): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    return verify(null, data, key, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}

export function signEd25519(privateKeyPem: string, data: Buffer): string {
  return sign(null, data, createPrivateKey(privateKeyPem)).toString("base64");
}

export function bundleSignaturePayload(bundle: BuiltinBundle): Buffer {
  const { signature: _s, ...rest } = bundle;
  return Buffer.from(canonicalJson(rest), "utf8");
}

export function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function cmpVersion(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}
