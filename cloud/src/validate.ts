import { privacyText, validProjection } from "../../engine/src/feedback/cloud-profile.ts";
import {
  MAX_CASES,
  MAX_CLOCK_SKEW_MS,
  MAX_PACKAGE_AGE_MS,
  MAX_PACKAGE_BYTES,
  packageDigest,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  verifyEd25519,
  type CloudEvolutionPackage,
} from "./protocol.ts";

/**
 * 服务端二次校验与隐私门（12-15 计划 Task 9）：
 * 客户端校验通过不是云端信任依据。这里独立检查 schema、大小、字段 allowlist、禁止字段、
 * 匿名安装 ID、同意模式、时钟、PII 残留、app 哈希、案例参数化、摘要与签名。
 */

export type ServerValidation = { ok: true; pkg: CloudEvolutionPackage } | { ok: false; code: string; reason: string };

const PACKAGE_ID = /^pkg-[A-Za-z0-9_-]{8,72}$/;
const SAMPLE_ID = /^smp-[0-9a-f]{24}$/;
const ANON_ID = /^anon-[0-9a-f]{16,64}$/;
const APP_HASH = /^app-[0-9a-f]{16}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const PARAM = "{{参数}}";
const PLATFORMS = new Set(["darwin", "win32", "linux", "android", "ios"]);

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
const CASE_FIELDS = new Set([
  "observedDay",
  "navigationFailure",
  "navigation",
  "sampleId",
  "runId",
  "events",
  "expected",
  "outcome",
  "failureTag",
  "rootOperation",
  "playbookFingerprint",
  "knowledgeVersion",
]);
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
const CLUSTER_FIELDS = new Set([
  "key",
  "primary",
  "secondary",
  "app",
  "rootOperation",
  "count",
  "apps",
  "runIds",
  "firstAt",
  "lastAt",
  "excluded",
]);
const EVENT_FIELDS = new Set([
  "event_id",
  "schema_version",
  "type",
  "run_id",
  "seq",
  "ts",
  "scope",
  "source",
  "causation_id",
  "subgoal_id",
  "payload",
]);
const SCOPE_FIELDS = new Set(["kind"]);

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

const PII_PATTERNS: ReadonlyArray<{ category: string; re: RegExp }> = [
  { category: "email", re: /[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/ },
  { category: "id_card", re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/ },
  { category: "phone", re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { category: "order", re: /(?<![0-9A-Za-z])\d{16,20}(?![0-9A-Za-z])/ },
  {
    category: "address",
    re: /(?:[一-龥]{2,8}(?:省|市))?[一-龥]{2,8}(?:区|县)[一-龥A-Za-z0-9]{2,20}(?:路|街|道)[一-龥A-Za-z0-9]{0,10}(?:号|弄)?/,
  },
  { category: "handle", re: /(?<![A-Za-z0-9_.])@[A-Za-z0-9_一-龥]{2,20}/ },
];

const SECRET_PATTERNS: readonly RegExp[] = [/sk-[A-Za-z0-9_-]{16,}/, /Bearer\s+[A-Za-z0-9._-]{10,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

function reject(code: string, reason: string): ServerValidation {
  return { ok: false, code, reason };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function keysWithin(value: unknown, allowed: ReadonlySet<string>, path: string): string | null {
  if (!isObj(value)) return `${path} 必须是对象`;
  for (const k of Object.keys(value)) if (!allowed.has(k)) return `${path} 含未允许的字段 ${k}`;
  return null;
}

function findForbiddenKey(value: unknown, path: string): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) return `${path}.${k}`;
      const hit = findForbiddenKey(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

/** 服务端隐私门：残留 PII 与密钥/凭据扫描。 */
export function privacyScan(pkg: unknown): { ok: true } | { ok: false; code: "pii_residual"; reason: string } {
  const text = privacyText(pkg);
  const hits = PII_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.category);
  if (hits.length > 0) return { ok: false, code: "pii_residual", reason: `去标识后仍有个人信息：${hits.join("、")}` };
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) return { ok: false, code: "pii_residual", reason: "包中疑似包含密钥或凭据" };
  }
  return { ok: true };
}

function argsParameterized(args: unknown): string | null {
  if (!isObj(args)) return "动作参数必须是对象";
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") {
      if (v === PARAM) continue;
      if (k === "package" && APP_HASH.test(v)) continue;
      if ((k === "key" || k === "clear_task") && /^[A-Za-z0-9_.-]{0,32}$/.test(v)) continue;
      return `动作参数未参数化：${k}`;
    }
    if (Array.isArray(v)) {
      if (v.some((x) => typeof x === "string" && x !== PARAM)) return `动作参数数组未参数化：${k}`;
      continue;
    }
    if (v && typeof v === "object") return `动作参数含未参数化对象：${k}`;
  }
  return null;
}

export interface ServerValidateOptions {
  now: number;
  clientPublicKeys: Record<string, string>;
  maxBytes?: number;
}

export function validatePackageServer(pkg: unknown, opts: ServerValidateOptions): ServerValidation {
  try {
    return validateParsed(pkg, opts);
  } catch {
    return reject("bad_schema", "包结构不合法");
  }
}

function validateParsed(pkg: unknown, opts: ServerValidateOptions): ServerValidation {
  if (!isObj(pkg)) return reject("schema_version", "包必须是对象");
  if (pkg["schemaVersion"] !== SCHEMA_VERSION) return reject("schema_version", `不支持的协议版本：${String(pkg["schemaVersion"])}`);
  const bytes = Buffer.byteLength(JSON.stringify(pkg), "utf8");
  const maxBytes = opts.maxBytes ?? MAX_PACKAGE_BYTES;
  if (bytes > maxBytes) return reject("too_large", `包大小 ${bytes} 超过上限 ${maxBytes}`);

  const topErr = keysWithin(pkg, TOP_FIELDS, "package");
  if (topErr) return reject("field_not_allowed", topErr);
  for (const [field, allowed] of [
    ["installation", INSTALL_FIELDS],
    ["consent", CONSENT_FIELDS],
    ["sampleWindow", WINDOW_FIELDS],
    ["integrity", INTEGRITY_FIELDS],
    ["stats", SNAPSHOT_FIELDS],
  ] as const) {
    const e = keysWithin(pkg[field], allowed, field);
    if (e) return reject("field_not_allowed", e);
  }
  if (pkg["app"] !== null && pkg["app"] !== undefined) {
    const e = keysWithin(pkg["app"], APP_FIELDS, "app");
    if (e) return reject("field_not_allowed", e);
  }
  if (isObj(pkg["integrity"]) && pkg["integrity"]["signature"] !== undefined) {
    const e = keysWithin(pkg["integrity"]["signature"], SIGNATURE_FIELDS, "integrity.signature");
    if (e) return reject("field_not_allowed", e);
  }
  const stats = pkg["stats"] as Record<string, unknown> | undefined;
  for (const [i, x] of ((stats?.["successExperiences"] as unknown[]) ?? []).entries()) {
    const e = keysWithin(x, EXPERIENCE_FIELDS, `stats.successExperiences[${i}]`);
    if (e) return reject("field_not_allowed", e);
  }
  for (const [i, x] of ((pkg["successExperiences"] as unknown[]) ?? []).entries()) {
    const e = keysWithin(x, EXPERIENCE_FIELDS, `successExperiences[${i}]`);
    if (e) return reject("field_not_allowed", e);
  }
  for (const [i, x] of ((pkg["failureClusters"] as unknown[]) ?? []).entries()) {
    const e = keysWithin(x, CLUSTER_FIELDS, `failureClusters[${i}]`);
    if (e) return reject("field_not_allowed", e);
  }

  // 安装身份
  const installation = pkg["installation"] as Record<string, unknown> | undefined;
  if (!installation || typeof installation["anonymousId"] !== "string" || !ANON_ID.test(installation["anonymousId"])) {
    return reject("bad_installation", "匿名安装 ID 必须是哈希后的 anon- 标识");
  }
  if (
    typeof installation["clientVersion"] !== "string" ||
    !VERSION.test(installation["clientVersion"]) ||
    typeof installation["engineVersion"] !== "string" ||
    !VERSION.test(installation["engineVersion"])
  ) {
    return reject("bad_installation", "客户端/引擎版本格式不合法");
  }
  if (typeof installation["platform"] !== "string" || !PLATFORMS.has(installation["platform"])) {
    return reject("bad_platform", `未知平台：${String(installation["platform"])}`);
  }

  // 同意模式
  const consent = pkg["consent"] as Record<string, unknown> | undefined;
  const mode = consent?.["mode"];
  if (mode !== "off" && mode !== "aggregate" && mode !== "samples") return reject("bad_consent", `未知回流模式：${String(mode)}`);
  if (mode === "off") return reject("consent_off", "回流已关闭，不应出站");
  if (typeof consent?.["policyVersion"] !== "string" || !consent["policyVersion"].trim()) return reject("bad_consent", "缺少同意策略版本");
  const cases = pkg["cases"];
  if (mode === "aggregate" && Array.isArray(cases) && cases.length > 0) return reject("cases_not_allowed", "aggregate 模式不能带单条案例");

  if (typeof pkg["packageId"] !== "string" || !PACKAGE_ID.test(pkg["packageId"])) return reject("bad_id", "packageId 不合法");

  // 时间窗与时钟
  const created = Date.parse(String(pkg["createdAt"]));
  if (!Number.isFinite(created)) return reject("bad_timestamp", "createdAt 不是合法时间");
  if (created > opts.now + MAX_CLOCK_SKEW_MS) return reject("clock_skew", "createdAt 明显晚于当前时间");
  if (opts.now - created > MAX_PACKAGE_AGE_MS) return reject("expired", "包已超过保留期");
  const win = pkg["sampleWindow"] as Record<string, unknown> | undefined;
  const from = Date.parse(String(win?.["from"]));
  const to = Date.parse(String(win?.["to"]));
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return reject("bad_timestamp", "sampleWindow 不合法");
  if (to > created + MAX_CLOCK_SKEW_MS) return reject("clock_skew", "sampleWindow 结束时间晚于打包时间");
  if (typeof win?.["runCount"] !== "number" || !Number.isInteger(win["runCount"]) || win["runCount"] < 0)
    return reject("bad_timestamp", "sampleWindow.runCount 不合法");

  // 作用域与 app 哈希
  const scope = pkg["scope"];
  if (scope !== "global" && scope !== "app") return reject("field_not_allowed", "scope 只能是 global 或 app");
  const app = pkg["app"] as Record<string, unknown> | null | undefined;
  if (scope === "app") {
    if (!app || typeof app["packageHash"] !== "string" || !APP_HASH.test(app["packageHash"]))
      return reject("bad_app_hash", "app 作用域缺少合法的包名哈希");
  } else if (app !== null && app !== undefined) {
    return reject("field_not_allowed", "global 作用域的 app 必须为 null");
  }
  for (const key of Object.keys((stats?.["byApp"] as Record<string, unknown>) ?? {})) {
    if (!APP_HASH.test(key)) return reject("bad_app_hash", `byApp 含未哈希的 app：${key}`);
  }
  for (const x of (stats?.["successExperiences"] as Array<Record<string, unknown>>) ?? []) {
    if (typeof x["app"] !== "string" || !APP_HASH.test(x["app"])) return reject("bad_app_hash", "成功经验含未哈希的 app");
  }
  for (const x of (pkg["successExperiences"] as Array<Record<string, unknown>>) ?? []) {
    if (typeof x["app"] !== "string" || !APP_HASH.test(x["app"])) return reject("bad_app_hash", "成功经验含未哈希的 app");
  }
  for (const c of (pkg["failureClusters"] as Array<Record<string, unknown>>) ?? []) {
    if (c["app"] !== null && (typeof c["app"] !== "string" || !APP_HASH.test(c["app"])))
      return reject("bad_app_hash", "失败簇含未哈希的 app");
    if (!Array.isArray(c["apps"]) || (c["apps"] as unknown[]).some((a) => typeof a !== "string" || !APP_HASH.test(a)))
      return reject("bad_app_hash", "失败簇含未哈希的 app");
  }

  // 禁止字段与隐私门
  const forbidden = findForbiddenKey(pkg, "package");
  if (forbidden) return reject("forbidden_field", `包里出现了禁止字段：${forbidden}`);
  const privacy = privacyScan(pkg);
  if (!privacy.ok) return reject(privacy.code, privacy.reason);

  // 案例
  if (cases !== undefined) {
    if (mode !== "samples") return reject("cases_not_allowed", "只有 samples 模式才能带案例");
    if (!Array.isArray(cases)) return reject("bad_case", "cases 必须是数组");
    if (cases.length > MAX_CASES) return reject("bad_case", `案例数超过上限 ${MAX_CASES}`);
    const seen = new Set<string>();
    for (const [i, rawCase] of cases.entries()) {
      const c = rawCase as Record<string, unknown>;
      const e = keysWithin(c, CASE_FIELDS, `cases[${i}]`);
      if (e) return reject("field_not_allowed", e);
      if (typeof c["sampleId"] !== "string" || !SAMPLE_ID.test(c["sampleId"])) return reject("bad_case", `cases[${i}] 的 sampleId 不合法`);
      if (seen.has(c["sampleId"])) return reject("bad_case", `案例 sampleId 重复：${c["sampleId"]}`);
      seen.add(c["sampleId"]);
      const outcome = c["outcome"];
      if (outcome !== "success" && outcome !== "fail") return reject("bad_case", `cases[${i}] 的 outcome 不合法`);
      const expected = c["expected"] as Record<string, unknown> | undefined;
      if (!expected || expected["outcome"] !== outcome) return reject("bad_case", `cases[${i}] 的 expected.outcome 与 outcome 不一致`);
      if (!Array.isArray(c["events"])) return reject("bad_case", `cases[${i}] 的 events 必须是数组`);
      for (const rawEvent of c["events"]) {
        const ev = rawEvent as Record<string, unknown>;
        const evErr = keysWithin(ev, EVENT_FIELDS, `cases[${i}].events`);
        if (evErr) return reject("field_not_allowed", evErr);
        const scopeErr = keysWithin(ev["scope"], SCOPE_FIELDS, `cases[${i}].scope`);
        if (scopeErr) return reject("field_not_allowed", scopeErr);
        if (ev["type"] === "ObservationTaken") {
          const payload = ev["payload"] as Record<string, unknown> | undefined;
          if (payload && ("frame" in payload || "tree" in payload)) return reject("forbidden_field", "案例里不能带截图或控件树");
        }
        if (ev["type"] === "ModelCalled") {
          const payload = ev["payload"] as Record<string, unknown> | undefined;
          if (payload && "input_refs" in payload) return reject("forbidden_field", "案例里不能带模型输入原件引用");
        }
        if (ev["type"] === "ActionRequested") {
          const payload = ev["payload"] as Record<string, unknown> | undefined;
          const argsErr = argsParameterized(payload?.["args"]);
          if (argsErr) return reject("bad_case", argsErr);
          const inverse = payload?.["inverse"] as Record<string, unknown> | null | undefined;
          if (inverse && inverse["args"] !== undefined) {
            const invErr = argsParameterized(inverse["args"]);
            if (invErr) return reject("bad_case", invErr);
          }
        }
      }
    }
  }

  // 摘要与签名（服务端独立重算）
  const integrity = pkg["integrity"] as Record<string, unknown> | undefined;
  if (!integrity || integrity["algorithm"] !== "sha256" || typeof integrity["digest"] !== "string")
    return reject("bad_digest", "缺少完整性摘要");
  const typed = pkg as unknown as CloudEvolutionPackage;
  const expectedDigest = packageDigest(typed);
  if (integrity["digest"] !== expectedDigest) return reject("bad_digest", "内容摘要与包内容不一致（包被改动过）");
  const sig = integrity["signature"] as Record<string, unknown> | undefined;
  if (!sig || sig["algorithm"] !== "ed25519" || typeof sig["keyId"] !== "string" || typeof sig["value"] !== "string") {
    return reject("unsigned", "上传包缺少签名");
  }
  const pub = opts.clientPublicKeys[sig["keyId"]];
  if (!pub) return reject("unknown_key", `未知签名 key：${sig["keyId"]}`);
  if (!verifyEd25519(pub, Buffer.from(expectedDigest, "utf8"), sig["value"])) return reject("bad_signature", "签名校验失败");

  if (!validProjection(typed)) return reject("bad_schema", "不符合结构化上报白名单");
  return { ok: true, pkg: typed };
}

export { PROTOCOL_VERSION };
