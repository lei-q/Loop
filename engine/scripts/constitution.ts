/**
 * 宪法签名工具（P3-7）。
 *
 * 用法：
 *   node scripts/constitution.ts keygen    # 生成密钥：私钥写 ~/.loop/constitution.key（0600），公钥写 config/constitution.pub
 *   node scripts/constitution.ts sign      # 改完 config/constitution.json 后重新签名（写 .sig）
 *   node scripts/constitution.ts verify    # 单独核对签名
 *
 * 私钥不进仓库：它只在本机，丢了要重新 keygen + sign（公钥会变，旧签名作废）。
 */

import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConstitution, signConstitution, verifyConstitution } from "../src/governance/constitution.ts";

const base = fileURLToPath(new URL("../", import.meta.url));
const rulesFile = join(base, "config/constitution.json");
const pubFile = join(base, "config/constitution.pub");
const keyFile = join(homedir(), ".loop/constitution.key");
const cmd = process.argv[2];

if (cmd === "keygen") {
  if (existsSync(keyFile)) {
    console.error(`私钥已存在：${keyFile}（要换密钥先手动删掉它）`);
    process.exit(1);
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  mkdirSync(join(homedir(), ".loop"), { recursive: true });
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  writeFileSync(pubFile, publicKey.export({ type: "spki", format: "pem" }) as string);
  console.log(`已生成密钥：私钥 ${keyFile}（0600），公钥 ${pubFile}`);
  console.log("下一步：node scripts/constitution.ts sign");
} else if (cmd === "sign") {
  if (!existsSync(keyFile)) {
    console.error(`找不到私钥 ${keyFile}；先运行 keygen`);
    process.exit(1);
  }
  const privateKey = readFileSync(keyFile, "utf8");
  const content = readFileSync(rulesFile, "utf8");
  writeFileSync(`${rulesFile}.sig`, `${signConstitution(content, privateKey)}\n`);
  console.log(`已签名：${rulesFile}.sig`);
} else if (cmd === "verify") {
  try {
    const rules = loadConstitution({ file: rulesFile });
    const content = readFileSync(rulesFile, "utf8");
    const pub = readFileSync(pubFile, "utf8");
    const ok = verifyConstitution(content, readFileSync(`${rulesFile}.sig`, "utf8").trim(), pub);
    console.log(`签名：${ok ? "通过" : "不通过"}；规则 ${rules.length} 条`);
    if (!ok) process.exitCode = 2;
  } catch (e) {
    console.error(`校验失败：${(e as Error).message}`);
    process.exitCode = 2;
  }
} else {
  console.error("用法：node scripts/constitution.ts keygen|sign|verify");
  process.exit(2);
}
