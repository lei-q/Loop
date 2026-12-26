import {
  CATEGORY_TIER,
  CONSTITUTION_RULES,
  DELEGABLE,
  NEVER_AUTONOMOUS,
  TIER_ORDER,
  type Category,
  type GuardRule,
  type RiskTier,
} from "./risk.ts";

export class GovernanceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "GovernanceError";
    this.code = code;
  }
}

/** 来自用户或维护方的确认；放宽规则、修改放权、授权原语都必须带上它。 */
export interface Approval {
  by: "user" | "maintainer";
  at: string;
  note?: string;
}

function requireApproval(approval: Approval | undefined, allowed: Approval["by"][], what: string): void {
  if (!approval || !allowed.includes(approval.by)) {
    throw new GovernanceError("approval_required", `${what}需要${allowed.map((b) => (b === "user" ? "用户" : "维护方")).join("或")}确认`);
  }
}

// ---------------------------------------------------------------------------
// 拦截规则库：宪法规则只读；习得规则只能自动新增，删除须确认（ADR 0004）
// ---------------------------------------------------------------------------

/** 习得规则允许的最低风险档：R2。习得规则只能让守卫更严，不能把目标判为更安全。 */
const LEARNED_MIN_TIER: RiskTier = "R2";

export class RuleBook {
  private constitution: readonly GuardRule[];
  private readonly learned = new Map<string, GuardRule>();
  private readonly reload?: { read: () => readonly GuardRule[]; onError: (message: string) => void };
  private sourceSnapshot: readonly GuardRule[];
  private lastReloadError: string | null = null;
  private generation = 0;

  constructor(constitution: readonly GuardRule[] = CONSTITUTION_RULES, learned: readonly GuardRule[] = [], reload?: { read: () => readonly GuardRule[]; onError: (message: string) => void }) {
    if (constitution.some((r) => r.origin !== "constitution")) {
      throw new GovernanceError("bad_origin", "宪法规则的 origin 必须是 constitution");
    }
    this.constitution = Object.freeze([...constitution]);
    this.sourceSnapshot = constitution;
    this.reload = reload;
    for (const r of learned) this.addLearned(r);
  }

  /** 影子评测沿用现有守卫与签名热更新，新规则只在本次评测内生效。 */
  forShadowRun(): RuleBook {
    this.refreshConstitution();
    return new RuleBook(this.constitution, this.learnedRules(), this.reload);
  }

  /** 使用前检查签名快照。更新失败不触碰现行规则和习得规则。 */
  refreshConstitution(): number {
    if (!this.reload) return this.generation;
    try {
      const next = this.reload.read();
      if (next !== this.sourceSnapshot) {
        const collision = next.find((r) => this.learned.has(r.id));
        if (collision) throw new GovernanceError("duplicate_rule", `宪法规则 ${collision.id} 与习得规则重名`);
        this.constitution = next;
        this.sourceSnapshot = next;
        this.generation++;
      }
      this.lastReloadError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== this.lastReloadError) {
        this.lastReloadError = message;
        this.reload.onError(message);
      }
    }
    return this.generation;
  }

  /** 自动新增习得规则：无需确认，但只能是 R2 及以上，且不能与宪法规则重名。 */
  addLearned(rule: GuardRule): void {
    if (rule.origin !== "learned") throw new GovernanceError("bad_origin", "习得规则的 origin 必须是 learned");
    if (TIER_ORDER[CATEGORY_TIER[rule.category]] < TIER_ORDER[LEARNED_MIN_TIER]) {
      throw new GovernanceError("would_loosen", `习得规则只能是 ${LEARNED_MIN_TIER} 及以上，不能把目标判为更安全`);
    }
    if (this.constitution.some((r) => r.id === rule.id) || this.learned.has(rule.id)) {
      throw new GovernanceError("duplicate_rule", `规则 ${rule.id} 已存在`);
    }
    this.learned.set(rule.id, Object.freeze({ ...rule }));
  }

  /** 删除（放宽）习得规则：必须由用户确认或由维护方下发。 */
  removeLearned(id: string, approval: Approval): void {
    requireApproval(approval, ["user", "maintainer"], "删除习得规则");
    if (this.constitution.some((r) => r.id === id)) {
      throw new GovernanceError("constitution_readonly", "宪法规则不能在运行中删除");
    }
    if (!this.learned.delete(id)) throw new GovernanceError("not_found", `习得规则 ${id} 不存在`);
  }

  /** 对某个 app 生效的全部规则。 */
  rulesFor(app: string | null): GuardRule[] {
    const ok = (r: GuardRule) => r.app === null || r.app === app;
    return [...this.constitution.filter(ok), ...[...this.learned.values()].filter(ok)];
  }

  learnedRules(): GuardRule[] {
    return [...this.learned.values()];
  }
}

// ---------------------------------------------------------------------------
// 放权设置：每个平台账号一个；只能由用户修改；支付、下单、R3 永不放权
// ---------------------------------------------------------------------------

export class AutonomySettings {
  readonly accountId: string;
  /** 键：类别；值：允许自动执行的目标集合，"*" 表示该类别下所有目标。 */
  private readonly grants = new Map<Category, Set<string>>();

  constructor(accountId: string) {
    this.accountId = accountId;
  }

  grant(category: Category, target: string, approval: Approval): void {
    requireApproval(approval, ["user"], "放权");
    if (NEVER_AUTONOMOUS.has(category)) {
      throw new GovernanceError("never_autonomous", `${category} 类动作永远不能放权`);
    }
    if (!DELEGABLE.has(category)) {
      throw new GovernanceError("not_delegable", `${category} 类动作不需要放权`);
    }
    const set = this.grants.get(category) ?? new Set<string>();
    set.add(target);
    this.grants.set(category, set);
  }

  revoke(category: Category, target: string, approval: Approval): void {
    requireApproval(approval, ["user"], "收回放权");
    this.grants.get(category)?.delete(target);
  }

  allows(category: Category, target: string | null): boolean {
    if (NEVER_AUTONOMOUS.has(category)) return false;
    const set = this.grants.get(category);
    if (!set) return false;
    return set.has("*") || (target !== null && set.has(target));
  }
}

// ---------------------------------------------------------------------------
// 原语清单：每台主机一个；主机原语只能经用户授权新增
// ---------------------------------------------------------------------------

export interface PrimitiveSpec {
  name: string;
  category: Extract<Category, "host_local" | "host_external_send">;
  purpose: string;
}

export class PrimitiveManifest {
  private readonly specs = new Map<string, PrimitiveSpec>();

  /** 设备原语天然存在，不需要授权。 */
  static isDevicePrimitive(name: string): boolean {
    return name.startsWith("act.") || name === "observe";
  }

  authorize(spec: PrimitiveSpec, approval: Approval): void {
    requireApproval(approval, ["user"], "新增主机原语");
    if (!spec.name.startsWith("host.")) {
      throw new GovernanceError("bad_primitive", "主机原语的名字必须以 host. 开头");
    }
    this.specs.set(spec.name, Object.freeze({ ...spec }));
  }

  get(name: string): PrimitiveSpec | undefined {
    return this.specs.get(name);
  }
}
