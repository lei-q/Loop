import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Scope } from "../trajectory/events.ts";
import { AccountConversion } from "./conversion.ts";
import { IdentityError, type Account, type AccountPort } from "./account-port.ts";

/**
 * 账号转换（契约 §4.1、P2-3）：本人 → 运营单向转换。
 * 引擎判定要清掉哪些「来自用户作用域的内容」，宿主在同一次调用里完成转换与清理。
 */

const acc = (id: string, over: Partial<Account> = {}): Account => ({
  id,
  platform: "xiaohongshu",
  kind: "self",
  scope: { kind: "account", account_id: id },
  quotas: {},
  boundDevices: ["dev-1"],
  ...over,
});

class FakeAccounts implements AccountPort {
  calls: Array<{ id: string; persona: string; cleared: readonly string[] }> = [];
  offline = false;
  private readonly accounts: Record<string, Account>;
  constructor(accounts: Record<string, Account>) {
    this.accounts = accounts;
  }
  async getAccount(id: string): Promise<Account> {
    if (this.offline) throw new Error("宿主没有响应");
    const a = this.accounts[id];
    if (!a) throw new IdentityError("unknown_account", `没有这个账号：${id}`);
    return a;
  }
  async quotaConsumed(): Promise<void> {}
  async convertToPersona(id: string, persona: string, cleared: readonly string[]): Promise<void> {
    if (this.offline) throw new Error("宿主没有响应");
    this.calls.push({ id, persona, cleared });
  }
}

const scopeOf = (id: string): Scope => ({ kind: "account", account_id: id });

function setup(accounts: Record<string, Account>) {
  const port = new FakeAccounts(accounts);
  const audit: string[] = [];
  return { port, audit, conv: new AccountConversion(port, (l) => audit.push(l), () => 1_000) };
}

describe("账号转换：本人 → 运营", () => {
  test("成功：只清掉来自用户作用域的内容，转换带上清理清单，并留审计", async () => {
    const { port, audit, conv } = setup({ acc_a: acc("acc_a") });
    const r = await conv.convertToPersona("acc_a", "运营人设", {
      scope: scopeOf("acc_a"),
      items: [
        { id: "c1", kind: "note", origin: "user" },
        { id: "c2", kind: "comment", origin: "user" },
        { id: "c3", kind: "note", origin: "account" },
      ],
    });
    assert.deepEqual(r.cleared, ["c1", "c2"], "只清用户作用域来的内容");
    assert.deepEqual(port.calls, [{ id: "acc_a", persona: "运营人设", cleared: ["c1", "c2"] }]);
    assert.equal(audit.length, 1);
    assert.match(audit[0]!, /acc_a/);
    assert.match(audit[0]!, /运营人设/);
    assert.match(audit[0]!, /2 条/);
  });

  test("单向：已经是运营账号的不能再转", async () => {
    const { port, conv } = setup({ acc_b: acc("acc_b", { kind: "persona", persona: "旧人设" }) });
    await assert.rejects(() => conv.convertToPersona("acc_b", "新", { scope: scopeOf("acc_b"), items: [] }), (e: unknown) => e instanceof IdentityError && e.code === "not_self_account");
    assert.equal(port.calls.length, 0, "没有发起转换");
  });

  test("清单不属于这个账号：拒绝并留痕，不发起转换", async () => {
    const { port, audit, conv } = setup({ acc_a: acc("acc_a"), acc_b: acc("acc_b") });
    await assert.rejects(() => conv.convertToPersona("acc_a", "人设", { scope: scopeOf("acc_b"), items: [] }), (e: unknown) => e instanceof IdentityError && e.code === "cross_account_denied");
    assert.equal(port.calls.length, 0);
    assert.equal(audit.length, 1);
  });

  test("端口故障：明确失败，不留下半转换状态", async () => {
    const { port, conv } = setup({ acc_a: acc("acc_a") });
    port.offline = true;
    await assert.rejects(() => conv.convertToPersona("acc_a", "人设", { scope: scopeOf("acc_a"), items: [] }), (e: unknown) => e instanceof IdentityError && e.code === "port_unavailable");
    assert.equal(port.calls.length, 0);
  });

  test("没有可清理的内容：照常转换，清单为空", async () => {
    const { port, conv } = setup({ acc_a: acc("acc_a") });
    const r = await conv.convertToPersona("acc_a", "人设", { scope: scopeOf("acc_a"), items: [{ id: "c9", kind: "note", origin: "account" }] });
    assert.deepEqual(r.cleared, []);
    assert.deepEqual(port.calls[0]!.cleared, []);
  });
});
