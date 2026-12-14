import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORY_TIER, type GuardRule, type RuleMatch } from "./risk.ts";

/**
 * 宪法外置与签名校验（P3-7）。
 *
 * 宪法规则以前写死在代码里：改一条规则要改代码、重新发版，也没法证明「跑的那份没被改过」。
 * 现在规则在 `config/constitution.json`，旁边是 detached 签名（`constitution.json.sig`）与公钥；
 * 启动时校验签名，**校验不过就拒绝启动**——安全底线宁可起不来，也不能带着被篡改的规则跑。
 *
 * 私钥不進仓库：默认放 `~/.loop/constitution.key`（0600）。`scripts/constitution.ts` 负责
 * 生成密钥、改规则后重新签名、单独核对。
 */

export class ConstitutionError extends Error {}

export interface ConstitutionFile {
  version: number;
  rules: GuardRule[];
}

// Bun 将独立可执行文件的模块和单文件资源放在虚拟根目录；源码运行仍读仓库的 config/。
declare const __LOOP_ENGINE_COMPILED__: boolean | undefined;
const CONFIG_DIR = typeof __LOOP_ENGINE_COMPILED__ !== "undefined" && __LOOP_ENGINE_COMPILED__
  ? "./"
  : "../../config/";
const DEFAULT_FILE = fileURLToPath(new URL(`${CONFIG_DIR}constitution.json`, import.meta.url));
const DEFAULT_PUBLIC_KEY = fileURLToPath(new URL(`${CONFIG_DIR}constitution.pub`, import.meta.url));

/** 给一段宪法文本签名（Ed25519）；返回 base64。 */
export function signConstitution(content: string, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  return sign(null, Buffer.from(content, "utf8"), key).toString("base64");
}

/** 校验签名；任何异常都当作不通过。 */
export function verifyConstitution(content: string, signatureB64: string, publicKeyPem: string): boolean {
  return verifyBytes(Buffer.from(content, "utf8"), signatureB64, publicKeyPem);
}

function verifyBytes(content: Buffer, signatureB64: string, publicKeyPem: string): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === "ed25519" && verify(null, content, key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export interface LoadConstitutionOptions {
  /** 规则文件；默认 `config/constitution.json`，可用 `LOOP_CONSTITUTION` 覆盖。 */
  file?: string;
  /** 公钥（PEM）；默认读 `config/constitution.pub`。 */
  publicKey?: string;
  /** 测试或离线核对时可以关掉；正常运行必须校验。 */
  requireSignature?: boolean;
}

/** 载入宪法规则：读文件 → 校验签名 → 校验结构。任何一步失败都抛错（调用方据此拒绝启动）。 */
export function loadConstitution(opts: LoadConstitutionOptions = {}): readonly GuardRule[] {
  if (opts.requireSignature !== false) return openConstitution(opts)();
  const file = constitutionPath(opts);
  return decodeRules(readContent(file), file);
}

export type SignedConstitutionOptions = Omit<LoadConstitutionOptions, "requireSignature">;

/** 固定路径和公钥；每次读实际字节，未变更时不重复验签或解析。 */
export function openConstitution(opts: SignedConstitutionOptions = {}): () => readonly GuardRule[] {
  const file = constitutionPath(opts);
  const publicKey = opts.publicKey ?? readPublicKey(file);
  let last: { content: Buffer; signature: string; rules: readonly GuardRule[] } | undefined;
  return () => {
    const content = readContent(file);
    let signature: string;
    try {
      signature = readFileSync(`${file}.sig`, "utf8").trim();
    } catch {
      throw new ConstitutionError(`宪法缺少签名文件：${file}.sig`);
    }
    if (last && last.signature === signature && last.content.equals(content)) return last.rules;
    if (!verifyBytes(content, signature, publicKey)) {
      throw new ConstitutionError(`宪法签名校验失败：${file} 可能被改过（或用错了密钥）`);
    }
    const rules = last?.content.equals(content) ? last.rules : decodeRules(content, file);
    last = { content, signature, rules };
    return rules;
  };
}

function constitutionPath(opts: SignedConstitutionOptions): string {
  return resolve(opts.file ?? process.env["LOOP_CONSTITUTION"] ?? DEFAULT_FILE);
}

function readContent(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (e) {
    throw new ConstitutionError(`读不到宪法文件 ${file}：${(e as Error).message}`);
  }
}

function decodeRules(content: Buffer, file: string): readonly GuardRule[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
  } catch (e) {
    throw new ConstitutionError(`宪法不是合法 JSON：${(e as Error).message}`);
  }
  return parseConstitution(parsed, file);
}

/** 结构校验：宁可起不来，也不要带着半份规则跑。 */
function parseConstitution(value: unknown, file: string): readonly GuardRule[] {
  if (value === null || typeof value !== "object") throw new ConstitutionError(`宪法格式不对：${file}`);
  const obj = value as Record<string, unknown>;
  if (obj["version"] !== 1) throw new ConstitutionError(`宪法版本不支持：${String(obj["version"])}`);
  const rules = obj["rules"];
  if (!Array.isArray(rules) || rules.length === 0) throw new ConstitutionError(`宪法没有规则：${file}`);
  const out: GuardRule[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of rules.entries()) {
    if (raw === null || typeof raw !== "object") throw new ConstitutionError(`第 ${i + 1} 条规则不是对象`);
    const r = raw as Record<string, unknown>;
    if (typeof r["id"] !== "string" || r["id"] === "") throw new ConstitutionError(`第 ${i + 1} 条规则缺少 id`);
    if (r["origin"] !== "constitution") throw new ConstitutionError(`规则 ${r["id"]} 的 origin 必须是 constitution`);
    if (typeof r["category"] !== "string" || !Object.hasOwn(CATEGORY_TIER, r["category"])) throw new ConstitutionError(`规则 ${r["id"]} 的 category 未知：${String(r["category"])}`);
    const app = r["app"];
    if (app !== null && (typeof app !== "string" || !app.trim())) throw new ConstitutionError(`规则 ${r["id"]} 的 app 必须是包名或 null`);
    if (seen.has(r["id"])) throw new ConstitutionError(`规则 id 重复：${r["id"]}`);
    seen.add(r["id"]);
    out.push(Object.freeze({
      id: r["id"],
      origin: "constitution",
      app,
      category: r["category"] as GuardRule["category"],
      match: parseMatch(r["match"], r["id"]),
    }));
  }
  return Object.freeze(out);
}

const LIST_MATCH = new Set<keyof RuleMatch>(["primitive", "textEquals", "textContains", "contentDescContains", "resourceIdContains", "activityContains"]);
const REGEX_MATCH = new Set<keyof RuleMatch>(["namePattern", "uriPattern"]);
const FLAG_MATCH = new Set<keyof RuleMatch>(["requiresPagePrice", "requiresPageContent", "tabAware"]);

function parseMatch(value: unknown, id: string): RuleMatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConstitutionError(`规则 ${id} 缺少有效的 match`);
  let hasCondition = false;
  for (const [field, val] of Object.entries(value) as [keyof RuleMatch, unknown][]) {
    const invalid = () => new ConstitutionError(`规则 ${id} 的 match.${field} 无效`);
    if (LIST_MATCH.has(field)) {
      if (!Array.isArray(val) || !val.length || val.some((v) => typeof v !== "string" || !v.trim())) throw invalid();
      Object.freeze(val);
      hasCondition = true;
    } else if (REGEX_MATCH.has(field)) {
      if (typeof val !== "string" || !val.trim()) throw invalid();
      try { new RegExp(val, field === "uriPattern" ? "i" : ""); } catch { throw invalid(); }
      hasCondition = true;
    } else if (FLAG_MATCH.has(field)) {
      if (typeof val !== "boolean") throw invalid();
      if (field !== "tabAware" && val) hasCondition = true;
    } else {
      throw invalid();
    }
  }
  if (!hasCondition) throw new ConstitutionError(`规则 ${id} 的 match 没有可生效的条件`);
  return Object.freeze(value) as RuleMatch;
}

function readPublicKey(file: string): string {
  try {
    return readFileSync(DEFAULT_PUBLIC_KEY, "utf8").trim();
  } catch {
    throw new ConstitutionError(`读不到宪法公钥 ${DEFAULT_PUBLIC_KEY}（规则文件 ${file}）`);
  }
}
