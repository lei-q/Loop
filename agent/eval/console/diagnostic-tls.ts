import forge from "node-forge";
import { randomBytes, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
export const random = () => randomBytes(24).toString("base64url");
export const hash = (s: string) => createHash("sha256").update(s).digest("base64url");
export function addresses() {
  const virtual = (name:string) => Number(/^(vEthernet|docker|br-|vbox|vmnet|VMware|WSL|Hyper-V)/i.test(name));
  return [
    ...new Set(
      Object.entries(networkInterfaces())
        .sort(([a],[b])=>virtual(a)-virtual(b))
        .flatMap(([,net]) => net ?? [])
        .filter(
          (n) =>
            !n.internal && n.family === "IPv4" && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address),
        )
        .map((n) => n.address)
        .concat("127.0.0.1"),
    ),
  ];
}
export function identity(folder: string) {
  const path = join(folder, "diagnostic-identity.json");
  if (!existsSync(path)) {
    const { pki, md } = forge;
    const root = pki.rsa.generateKeyPair(2048);
    const leaf = pki.rsa.generateKeyPair(2048);
    function cert(key: forge.pki.rsa.PublicKey, ca: boolean) {
      const c = pki.createCertificate();
      c.publicKey = key;
      c.serialNumber = "01" + randomBytes(16).toString("hex");
      c.validity.notBefore = new Date(Date.now() - 86400000);
      c.validity.notAfter = new Date(Date.now() + 86400000 * 365 * 3);
      const issuer = [{ name: "commonName", value: "Loop Diagnostics " + random() }];
      c.setSubject(ca ? issuer : [{ name: "commonName", value: "loop-diagnostics.local" }]);
      c.setExtensions(
        ca
          ? [
              { name: "basicConstraints", cA: true, critical: true },
              { name: "keyUsage", keyCertSign: true },
            ]
          : [
              { name: "basicConstraints", cA: false },
              { name: "subjectAltName", altNames: [{ type: 2, value: "loop-diagnostics.local" }] },
              { name: "extKeyUsage", serverAuth: true },
              { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
            ],
      );
      return c;
    }
    const ca = cert(root.publicKey, true);
    ca.setIssuer(ca.subject.attributes);
    ca.sign(root.privateKey, md.sha256.create());
    const server = cert(leaf.publicKey, false);
    server.setIssuer(ca.subject.attributes);
    server.sign(root.privateKey, md.sha256.create());
    // Only the server key is retained. Clients trust this one installation's root.
    writeFileSync(
      path,
      JSON.stringify({
        ca: pki.certificateToPem(ca),
        cert: pki.certificateToPem(server),
        key: pki.privateKeyToPem(leaf.privateKey),
      }),
      { flag: "wx", mode: 0o600 },
    );
  }
  return JSON.parse(readFileSync(path, "utf8")) as { ca: string; cert: string; key: string };
}
