import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("usage: node cloud/scripts/export-bundle-public-key.ts /path/to/config.json");
const config = JSON.parse(readFileSync(file, "utf8")) as { bundleKeyId?: unknown; bundlePrivateKeyPem?: unknown };
if (typeof config.bundleKeyId !== "string" || typeof config.bundlePrivateKeyPem !== "string") throw new Error("config must contain bundleKeyId and bundlePrivateKeyPem");
const key = createPublicKey(config.bundlePrivateKeyPem);
if (key.asymmetricKeyType !== "ed25519") throw new Error("bundle key must be Ed25519");
const publicKeyPem = key.export({ type: "spki", format: "pem" }).toString();
console.log(JSON.stringify({ [config.bundleKeyId]: publicKeyPem }));
