import { createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { newInstallation } from "./cloud-contract.ts";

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
