import { createHash } from "node:crypto";

/**
 * 技能端口（引擎接口契约 §4.3）。
 *
 * 引擎独占：登记、验签、版本不可变、生效 / 回滚；沙箱执行留到 P2-8。
 * 宿主只经这个端口列技能、装候选、启用禁用回滚，不自己判断技能是否可信。
 */

export type SkillSource = "builtin" | "third_party" | "self";

export interface SkillPackage {
  id: string;
  /** 版本号由内容算出：内容一改版本就变，所以「同一版本装着不同内容」不可能悄悄存在。 */
  version: string;
  source: SkillSource;
  content: string;
  signature: string;
}

export interface SkillEntry {
  id: string;
  source: SkillSource;
  /** 已登记的版本，按登记顺序。 */
  versions: string[];
  /** 当前生效的版本；候选或已禁用时为 null。 */
  activeVersion: string | null;
}

/** 验签：签名怎么算由签名方案决定，端口只问「这个包能过吗」。 */
export interface SignatureVerifier {
  verify(pkg: SkillPackage): boolean;
}

/** 宿主 → 引擎的登记表通道（契约 §4.3：反向请求）。 */
export interface SkillStorePort {
  list(): Promise<SkillEntry[]>;
  install(pkg: SkillPackage): Promise<{ id: string; version: string }>;
  enable(id: string, version: string): Promise<void>;
  disable(id: string): Promise<void>;
  rollback(id: string, version: string): Promise<void>;
}

export type SkillErrorCode = "content_tampered" | "bad_signature" | "unknown_skill" | "unknown_version";

export class SkillError extends Error {
  readonly code: SkillErrorCode;
  constructor(code: SkillErrorCode, message: string) {
    super(message);
    this.name = "SkillError";
    this.code = code;
  }
}

/** 版本号 = 内容哈希。安装时核对它，内容被改过的包一眼就能看出来。 */
export function contentVersion(content: string): string {
  return `v-${createHash("sha256").update(content).digest("hex").slice(0, 12)}`;
}

interface Recorded {
  source: SkillSource;
  versions: string[];
  activeVersion: string | null;
}

export class SkillRegistry implements SkillStorePort {
  private readonly skills = new Map<string, Recorded>();
  private readonly verifier: SignatureVerifier;

  constructor(verifier: SignatureVerifier) {
    this.verifier = verifier;
  }

  async list(): Promise<SkillEntry[]> {
    return [...this.skills].map(([id, s]) => ({ id, source: s.source, versions: [...s.versions], activeVersion: s.activeVersion }));
  }

  async install(pkg: SkillPackage): Promise<{ id: string; version: string }> {
    // 先核对内容与版本：签名合格的包也可能内容与声明的版本对不上
    if (contentVersion(pkg.content) !== pkg.version) {
      throw new SkillError("content_tampered", `技能 ${pkg.id} 的内容与声明的版本 ${pkg.version} 对不上，拒绝安装`);
    }
    if (!this.verifier.verify(pkg)) {
      throw new SkillError("bad_signature", `技能 ${pkg.id} 的签名无效，拒绝安装`);
    }
    const existing = this.skills.get(pkg.id);
    if (existing) {
      // 版本不可变：同版本同内容是幂等的；同版本不同内容已被上面的哈希核对挡住
      if (!existing.versions.includes(pkg.version)) existing.versions.push(pkg.version);
    } else {
      this.skills.set(pkg.id, { source: pkg.source, versions: [pkg.version], activeVersion: null });
    }
    return { id: pkg.id, version: pkg.version };
  }

  async enable(id: string, version: string): Promise<void> {
    const skill = this.require(id);
    if (!skill.versions.includes(version)) throw new SkillError("unknown_version", `技能 ${id} 没有版本 ${version}`);
    skill.activeVersion = version;
  }

  async disable(id: string): Promise<void> {
    this.require(id).activeVersion = null;
  }

  async rollback(id: string, version: string): Promise<void> {
    await this.enable(id, version);
  }

  private require(id: string): Recorded {
    const skill = this.skills.get(id);
    if (!skill) throw new SkillError("unknown_skill", `没有登记过技能 ${id}`);
    return skill;
  }
}
