import type { Scope } from "../trajectory/events.ts";
import { IdentityError, type AccountPort, type AuditSink } from "./account-port.ts";

/**
 * 账号转换（契约 §4.1、P2-3）：本人账号单向转为运营账号（人设）。
 *
 * 分工：宿主提供内容清单与持久化，引擎判定规则——只能单向转、清单必须属于这个账号、
 * 哪些内容要清掉（来自用户作用域的）、并留审计。转换与清理在同一次宿主调用里落地，
 * 避免「转了但没清」或「清了但没转」的中间状态。
 */

/** 账号作用域里的一条内容。 */
export interface ContentItem {
  id: string;
  kind: string;
  /** 这条内容从哪来：用户作用域来的，转换时必须清掉。 */
  origin: "user" | "account";
}

/** 宿主提供的账号内容清单。 */
export interface ContentInventory {
  scope: Scope;
  items: ContentItem[];
}

function scopeName(scope: Scope): string {
  return scope.kind === "account" ? scope.account_id : "用户作用域";
}

export class AccountConversion {
  private readonly port: AccountPort;
  private readonly audit: AuditSink;
  private readonly now: () => number;

  constructor(port: AccountPort, audit: AuditSink, now: () => number) {
    this.port = port;
    this.audit = audit;
    this.now = now;
  }

  async convertToPersona(accountId: string, persona: string, inventory: ContentInventory): Promise<{ cleared: string[] }> {
    // 清单必须是这个账号自己的：拿别的账号的清单做清理，等于跨账号删除
    if (inventory.scope.kind !== "account" || inventory.scope.account_id !== accountId) {
      const message = `跨账号访问被拒：内容清单属于 ${scopeName(inventory.scope)}，不能用于转换 ${accountId}`;
      this.audit(`${new Date(this.now()).toISOString()} ${message}`);
      throw new IdentityError("cross_account_denied", message);
    }

    const account = await this.loadAccount(accountId);
    // 单向：运营账号不能转回本人，也不能再转一次
    if (account.kind !== "self") {
      throw new IdentityError("not_self_account", `账号 ${accountId} 是运营账号（${account.persona ?? "未命名"}），不能转换；转换是单向的`);
    }

    const cleared = inventory.items.filter((i) => i.origin === "user").map((i) => i.id);
    try {
      await this.port.convertToPersona(accountId, persona, cleared);
    } catch (e) {
      if (e instanceof IdentityError) throw e;
      throw new IdentityError("port_unavailable", `转换没有落地：${(e as Error).message}`);
    }
    this.audit(`${new Date(this.now()).toISOString()} 账号 ${accountId} 转为运营账号「${persona}」，清理来自用户作用域的内容 ${cleared.length} 条`);
    return { cleared };
  }

  private async loadAccount(accountId: string) {
    try {
      return await this.port.getAccount(accountId);
    } catch (e) {
      if (e instanceof IdentityError) throw e;
      throw new IdentityError("port_unavailable", `账号端口不可用：${(e as Error).message}`);
    }
  }
}
