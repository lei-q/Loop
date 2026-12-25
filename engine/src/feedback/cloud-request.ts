import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newInstallation } from "./cloud-contract.ts";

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
    const { privateKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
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

export function readInstallation(file: string) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof raw.secret !== "string" ||
    !raw.secret ||
    raw.anonymousId !== newInstallation({ secret: raw.secret }).anonymousId ||
    raw.keyId !== `inst-${raw.anonymousId.slice(5)}`
  )
    throw new Error("安装身份不匹配");
  const key = createPublicKey(raw.privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("安装签名算法不匹配");
  return {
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
