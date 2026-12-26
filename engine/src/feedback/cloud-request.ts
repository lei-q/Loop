import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { MAX_PACKAGE_AGE_MS, newInstallation } from "./cloud-contract.ts";

/** 同一部署、同一安装下的不同手机与账号共享一个投票身份。队列仍属于各分区。 */
function installationFile(dataDir: string, origin: string) {
  const service = createHash("sha256").update(origin).digest("hex");
  return join(dirname(dataDir), ".installations", service + ".json");
}

export function deploymentIdentity(dataDir: string, origin: string) {
  return ensureInstallation(installationFile(dataDir, origin));
}

export function eraseRequest(dataDir: string, origin: string, throughMs: number) {
  if (!Number.isSafeInteger(throughMs) || throughMs < 1 || throughMs > Date.now() + 300_000) throw Error("撤回时间无效");
  const path = installationFile(dataDir, origin);
  if (!existsSync(path)) return null;
  const identity = readInstallation(path);
  return signCloudRequest(identity, "/v1/evolution/installations/erase", {
    installationId: identity.anonymousId, publicKey: identity.publicKeyPem, throughMs,
  });
}

export function ensureInstallation(file: string) {
  if (!existsSync(file)) {
    const inst = newInstallation();
    const privateKeyPem = newSigningKey();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + "." + inst.anonymousId + ".tmp";
    writeFileSync(tmp, JSON.stringify({ ...inst, keyId: "inst-" + inst.anonymousId.slice(5), privateKeyPem }), {
      mode: 0o600, flag: "wx", flush: true,
    });
    try {
      linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(tmp);
    }
  }
  return readInstallation(file);
}

function newSigningKey() {
  return generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function replaceFile(file: string, value: object) {
  const tmp = file + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
  try {
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  if (process.platform !== "win32") {
    const dir = openSync(dirname(file), "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
  }
}

/** 管理操作针对已有部署。未确认时，保留相同的待切换私钥，阻止旧身份继续上报。 */
export async function manageInstallation(
  dataDir: string,
  origin: string,
  action: "rotate" | "revoke",
  transport: (request: ReturnType<typeof signCloudRequest>) => Promise<number>,
) {
  if (action !== "rotate" && action !== "revoke") throw Error("未知身份操作");
  const url = new URL(origin);
  if (url.origin !== origin || !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")))
    throw Error("请使用登记时的 HTTPS 源地址或本机回环地址");
  const file = installationFile(dataDir, origin);
  if (!existsSync(file)) throw Error("该部署尚未注册本机身份");
  const lock = new DatabaseSync(file + ".lock.sqlite");
  try {
    lock.exec("BEGIN IMMEDIATE");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (raw.revoked && action === "revoke") return;
    const current = parseInstallation(raw);
    if (raw.pending && raw.pending.action !== action) throw Error("请先重试上一次身份变更");
    const pending = raw.pending ?? { action, ...(action === "rotate" ? { key: newSigningKey() } : {}) };
    if (!raw.pending) replaceFile(file, { ...raw, pending });
    const next = action === "rotate" ? parseInstallation({ ...raw, privateKeyPem: pending.key }) : null;
    const path = "/v1/evolution/installations/" + action;
    const body = { installationId: current.anonymousId, ...(next ? { publicKey: next.publicKeyPem } : {}) };
    let status = await transport(signCloudRequest(current, path, body));
    // 上一次操作可能已提交但丢失应答。新凭据只能确认同一把公钥。
    if (next && status === 401) status = await transport(signCloudRequest(next, path, body));
    if (status !== 200) throw Error("云端未确认身份变更，请联网后重试原操作");
    if (!next) {
      replaceFile(file, { revoked: true, keyId: current.keyId, anonymousId: current.anonymousId });
      return;
    }
    const now = Date.now();
    const previous = [{ publicKey: current.publicKeyPem, until: now + MAX_PACKAGE_AGE_MS },
      ...current.previousKeys.filter(k => k.until > now)];
    replaceFile(file, { anonymousId: current.anonymousId, keyId: current.keyId, secret: current.secret,
      privateKeyPem: next.privateKeyPem, previousKeys: previous });
  } finally {
    lock.close();
  }
}

export function readInstallation(file: string) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (raw.pending) throw Error("匿名身份变更尚未确认，请重试原操作");
  return parseInstallation(raw);
}

interface RetiredKey {
  publicKey: string;
  until: number;
}

function parseInstallation(raw: Record<string, unknown>) {
  if (raw.revoked) throw Error("匿名安装身份已吊销");
  if (
    typeof raw.secret !== "string" ||
    !raw.secret ||
    typeof raw.anonymousId !== "string" || typeof raw.privateKeyPem !== "string" ||
    raw.anonymousId !== newInstallation({ secret: raw.secret }).anonymousId ||
    raw.keyId !== `inst-${raw.anonymousId.slice(5)}`
  )
    throw new Error("安装身份不匹配");
  const previousKeys = raw.previousKeys ?? [];
  if (!Array.isArray(previousKeys) || !previousKeys.every(k => typeof k?.publicKey === "string" &&
    k.publicKey.startsWith("-----BEGIN PUBLIC KEY-----") && Number.isSafeInteger(k.until))) throw Error("轮换记录无效");
  const key = createPublicKey(raw.privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("安装签名算法不匹配");
  return {
    previousKeys: previousKeys as RetiredKey[],
    anonymousId: String(raw.anonymousId),
    secret: String(raw.secret),
    keyId: String(raw.keyId),
    privateKeyPem: String(raw.privateKeyPem),
    publicKeyPem: key.export({ format: "pem", type: "spki" }).toString(),
  };
}

/** 先签名再交给宿主。正文原样发送，不能在 JSON-RPC 另一端重新序列化。 */
export function signCloudRequest(identity: { keyId: string; privateKeyPem: string }, path: string, data?: unknown) {
  const method = data === undefined ? "GET" : "POST";
  const body = JSON.stringify(data) ?? "";
  const at = String(Date.now());
  const signature = sign(null, Buffer.from([method, path, at, body].join("\n")), identity.privateKeyPem).toString("base64");
  return { path, body, at, signature, keyId: identity.keyId };
}
