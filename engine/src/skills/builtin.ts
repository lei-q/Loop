import { createHash } from "node:crypto";
import { contentVersion, type SignatureVerifier, type SkillPackage } from "./skill-port.ts";
import type { SkillStep } from "./sandbox.ts";

/**
 * 内置技能（契约 §4.3、P2-9）：随引擎一起发布、只读、走「登记 → 验签 → 沙箱执行」的完整路径。
 *
 * 签名用「内容 + 版本 + 来源」算出的固定值，**只防改动，不防伪造**：
 * 能改引擎二进制的人本来就能改一切，内置技能的威胁模型是「包被替换/损坏」，不是「有人伪造签名」。
 * 第三方技能要真签名，那是签发与分发的另一件事（M3 迁移时再定）。
 */

export interface BuiltinSkill {
  id: string;
  description: string;
  steps: readonly SkillStep[];
}

export const BUILTINS: readonly BuiltinSkill[] = [
  {
    id: "xhs.open-general-settings",
    description: "进入小红书的通用设置（只读，不点开关）",
    steps: [
      { primitive: "act.tap", target: { content_desc: "我" } },
      { primitive: "act.tap", target: { content_desc: "菜单" } },
      { primitive: "act.tap", target: { content_desc: "设置" } },
      { primitive: "act.tap", target: { text: "通用设置" } },
    ],
  },
];

export function builtinSignature(id: string, version: string): string {
  return `builtin:${createHash("sha256").update(`${id}|${version}|builtin`).digest("hex").slice(0, 16)}`;
}

/** 把内置技能做成可登记的包：版本就是内容哈希，签名由版本推出。 */
export function builtinPackage(skill: BuiltinSkill): SkillPackage {
  const content = JSON.stringify(skill.steps);
  const version = contentVersion(content);
  return { id: skill.id, version, source: "builtin", content, signature: builtinSignature(skill.id, version) };
}

/** 内置技能的验签：来源必须是 builtin，id 必须是随包发布的那个，内容必须与发布的一致。 */
export class BuiltinVerifier implements SignatureVerifier {
  verify(pkg: SkillPackage): boolean {
    if (pkg.source !== "builtin") return false;
    const skill = BUILTINS.find((b) => b.id === pkg.id);
    if (!skill) return false;
    return pkg.content === JSON.stringify(skill.steps) && contentVersion(pkg.content) === pkg.version && pkg.signature === builtinSignature(pkg.id, pkg.version);
  }
}
