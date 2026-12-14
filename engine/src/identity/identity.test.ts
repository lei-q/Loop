import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Scope } from "../trajectory/events.ts";
import { AccountAccess, IdentityError, hasQuota, type Account, type AccountPort } from "./account-port.ts";

/**
 * 身份端口（契约 §4.1）：引擎只做规则——作用域隔离、配额判定、转换审计；
 * 账号主数据在宿主。这里用假适配器验收规则，不接宿主。
 */

const acc = (id: string, over: Partial<Account> = {}): Account => ({
  id,
  platform: "xiaohongshu",
  kind: "self",
  scope: { kind: "account", account_id: id },
  quotas: { social: 3 },
  boundDevices: ["dev-1"],
  ...over,
});

/** 假适配器：内存里的账号表 + 用量账本。 */
class FakeAccounts implements AccountPort {
  readonly written: Array<{ id: string; category: string; n: number }> = [];
  offline = false;
  private readonly accounts: Record<string, Account>;
  constructor(accounts: Record<string, Account> = {}) {
    this.accounts = accounts;
  }
  async getAccount(id: string): Promise<Account> {
    if (this.offline) throw new Error("端口不可用：宿主没有响应");
    const a = this.accounts[id];
    if (!a) throw new IdentityError("unknown_account", `没有这个账号：${id}`);
    return a;
  }
  async quotaConsumed(id: string, category: string, n: number): Promise<void> {
    if (this.offline) throw new Error("端口不可用：宿主没有响应");
    this.written.push({ id, category, n });
  }
  async convertToPersona(): Promise<void> {}
}

const scopeOf = (id: string): Scope => ({ kind: "account", account_id: id });
const userScope: Scope = { kind: "user" };

function access(port: AccountPort, audit: string[] = []) {
  return {
    audit,
    a: new AccountAccess(port, (line) => audit.push(line), () => 1_000),
  };
}

describe("身份端口：作用域隔离", () => {
  test("同账号读自己的账号：放行", async () => {
    const { a } = access(new FakeAccounts({ acc_a: acc("acc_a") }));
    const got = await a.accountForRun(scopeOf("acc_a"), "acc_a");
    assert.equal(got.id, "acc_a");
  });

  test("跨账号读：拒绝并留痕", async () => {
    const { a, audit } = access(new FakeAccounts({ acc_a: acc("acc_a"), acc_b: acc("acc_b") }));
    await assert.rejects(() => a.accountForRun(scopeOf("acc_a"), "acc_b"), (e: unknown) => e instanceof IdentityError && e.code === "cross_account_denied");
    assert.equal(audit.length, 1);
    assert.match(audit[0]!, /acc_a.*acc_b/);
  });

  test("用户作用域不能读任何平台账号", async () => {
    const { a } = access(new FakeAccounts({ acc_a: acc("acc_a") }));
    await assert.rejects(() => a.accountForRun(userScope, "acc_a"), (e: unknown) => e instanceof IdentityError && e.code === "cross_account_denied");
  });

  test("配额回写同账号放行、跨账号拒绝；跨账号时不写账本", async () => {
    const port = new FakeAccounts({ acc_a: acc("acc_a"), acc_b: acc("acc_b") });
    const { a } = access(port);
    await a.consumeQuota(scopeOf("acc_a"), "acc_a", "social", 1);
    assert.deepEqual(port.written, [{ id: "acc_a", category: "social", n: 1 }]);
    await assert.rejects(() => a.consumeQuota(scopeOf("acc_a"), "acc_b", "social", 1), /cross_account_denied|跨账号/);
    assert.equal(port.written.length, 1, "被拒绝的写入没有落到端口");
  });

  test("端口不可用：明确失败，不当成账号不存在", async () => {
    const port = new FakeAccounts({ acc_a: acc("acc_a") });
    port.offline = true;
    const { a } = access(port);
    await assert.rejects(() => a.accountForRun(scopeOf("acc_a"), "acc_a"), (e: unknown) => e instanceof IdentityError && e.code === "port_unavailable");
  });

  test("账号不存在：与端口故障分开", async () => {
    const { a } = access(new FakeAccounts({}));
    await assert.rejects(() => a.accountForRun(scopeOf("acc_x"), "acc_x"), (e: unknown) => e instanceof IdentityError && e.code === "unknown_account");
  });
});

describe("身份端口：配额判定", () => {
  test("够用、刚好用完、不够", () => {
    const a = acc("acc_a", { quotas: { social: 2 } });
    assert.equal(hasQuota(a, "social", 1), true);
    assert.equal(hasQuota(a, "social", 2), true);
    assert.equal(hasQuota(a, "social", 3), false);
  });

  test("没有配置的类别按 0 算：不能凭猜测给出额度", () => {
    assert.equal(hasQuota(acc("acc_a"), "unknown_kind", 1), false);
  });
});
