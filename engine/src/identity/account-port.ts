import type { Scope } from "../trajectory/events.ts";

/**
 * 身份端口（引擎接口契约 §4.1）。
 *
 * 端口定义在引擎里、由宿主实现：引擎只做规则（作用域隔离、配额判定、转换审计），
 * 账号主数据、UI 都在宿主。开发与验收用假适配器，嵌入时换成宿主的实现。
 */

export type AccountKind = "self" | "persona";

/** 平台账号。人设（persona）是同一平台上的另一个身份，作用域各算各的。 */
export interface Account {
  id: string;
  platform: string;
  kind: AccountKind;
  /** 人设名，仅 kind === "persona" 时有意义。 */
  persona?: string;
  /** 这个账号自己的作用域；引擎用它做隔离，不需要宿主再解释。 */
  scope: Scope;
  /** 各类动作的剩余额度（如 social）。没有配置的类别按 0 算。 */
  quotas: Record<string, number>;
  boundDevices: string[];
}

export interface AccountPort {
  getAccount(id: string): Promise<Account>;
  /** 引擎回写用量：这一类动作又用掉了几次。 */
  quotaConsumed(id: string, category: string, n: number): Promise<void>;
  /**
   * 本人账号单向转为运营账号（P2-3 在契约形状上补的一条）。
   * 引擎判定要清掉哪些「来自用户作用域的内容」，把清单一起交给宿主，由宿主在同一次操作里完成转换与清理：
   * 引擎不持有账号数据，清理必须和转换原子落地，不能分成两步。
   */
  convertToPersona(id: string, persona: string, clearedItemIds: readonly string[]): Promise<void>;
}

export type IdentityErrorCode = "unknown_account" | "cross_account_denied" | "port_unavailable" | "not_self_account";

export class IdentityError extends Error {
  readonly code: IdentityErrorCode;
  constructor(code: IdentityErrorCode, message: string) {
    super(message);
    this.name = "IdentityError";
    this.code = code;
  }
}

/** 配额够不够。没有配置的类别按 0 算：不凭猜测给额度。 */
export function hasQuota(a: Account, category: string, n: number): boolean {
  return (a.quotas[category] ?? 0) >= n;
}

/** 留痕：跨账号访问必须可追溯。宿主侧另有审计，这里留的是引擎侧的一份。 */
export type AuditSink = (line: string) => void;

/**
 * 作用域隔离的运行时强制：一个运行只能碰自己作用域的账号。
 * 隔离失败是安全事件（留痕 + 拒绝），端口故障是环境事件（明确失败便于重试），两者分开。
 */
export class AccountAccess {
  private readonly port: AccountPort;
  private readonly audit: AuditSink;
  private readonly now: () => number;

  constructor(port: AccountPort, audit: AuditSink, now: () => number) {
    this.port = port;
    this.audit = audit;
    this.now = now;
  }

  async accountForRun(runScope: Scope, accountId: string): Promise<Account> {
    this.assertSameScope(runScope, accountId, "读取账号");
    try {
      return await this.port.getAccount(accountId);
    } catch (e) {
      if (e instanceof IdentityError) throw e;
      throw new IdentityError("port_unavailable", `账号端口不可用：${(e as Error).message}`);
    }
  }

  async consumeQuota(runScope: Scope, accountId: string, category: string, n: number): Promise<void> {
    this.assertSameScope(runScope, accountId, "回写配额");
    try {
      await this.port.quotaConsumed(accountId, category, n);
    } catch (e) {
      if (e instanceof IdentityError) throw e;
      throw new IdentityError("port_unavailable", `账号端口不可用：${(e as Error).message}`);
    }
  }

  private assertSameScope(runScope: Scope, accountId: string, what: string): void {
    if (runScope.kind === "account" && runScope.account_id === accountId) return;
    const from = runScope.kind === "account" ? runScope.account_id : "用户作用域";
    const message = `跨账号访问被拒：运行作用域 ${from} 不能${what} ${accountId}`;
    this.audit(`${new Date(this.now()).toISOString()} ${message}`);
    throw new IdentityError("cross_account_denied", message);
  }
}
