import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ProposalError, ProposalQueue, type Proposal } from "./proposals.ts";

/**
 * 提案队列（契约 §18.4、P2-13）：系统无权自改的部分（放宽规则、训练数据、内置技能）提出建议，
 * 由维护方或用户决定。引擎只能提案，不能自己批——状态机只认 pending → approved / rejected / expired。
 */

const base = {
  kind: "relax_rule" as const,
  createdAt: "2026-12-11T10:00:00.000Z",
  evidence: { runIds: ["task-1", "task-2"], summary: "同一守卫规则误拦 2 次" },
  trigger: "再误拦 1 次即建议放宽",
  expiresAt: "2026-12-25T10:00:00.000Z",
};

describe("提案队列：创建与状态", () => {
  test("新建提案是待审；证据与触发条件原样保留", () => {
    const q = new ProposalQueue();
    const p = q.create(base);
    assert.equal(p.state, "pending");
    assert.match(p.id, /^pr-/);
    assert.deepEqual(p.evidence, base.evidence);
    assert.equal(p.trigger, base.trigger);
    assert.equal(q.list().length, 1);
  });

  test("没有证据的提案：拒绝创建（空口建议不进队列）", () => {
    const q = new ProposalQueue();
    assert.throws(() => q.create({ ...base, evidence: { runIds: [], summary: "随便说说" } }), (e: unknown) => e instanceof ProposalError && e.code === "missing_evidence");
    assert.equal(q.list().length, 0);
  });

  test("同内容重复提交：返回同一条，不产生重复提案", () => {
    const q = new ProposalQueue();
    const a = q.create(base);
    const b = q.create(base);
    assert.equal(a.id, b.id);
    assert.equal(q.list().length, 1);
  });
});

describe("提案队列：审核", () => {
  test("通过：记下谁批的、什么时候、为什么", () => {
    const q = new ProposalQueue();
    const p = q.create(base);
    q.approve(p.id, { by: "maintainer", at: "2026-12-12T09:00:00.000Z", reason: "证据够" });
    const [got] = q.list();
    assert.equal(got!.state, "approved");
    assert.equal(got!.decidedBy, "maintainer");
    assert.equal(got!.reason, "证据够");
    assert.equal(q.list({ state: "approved" }).length, 1);
    assert.equal(q.list({ state: "pending" }).length, 0);
  });

  test("拒绝：状态与理由都要留下", () => {
    const q = new ProposalQueue();
    const p = q.create(base);
    q.reject(p.id, { by: "user", at: "2026-12-12T09:00:00.000Z", reason: "不划算" });
    assert.equal(q.list()[0]!.state, "rejected");
    assert.equal(q.list()[0]!.reason, "不划算");
  });

  test("已经审过的不能再审", () => {
    const q = new ProposalQueue();
    const p = q.create(base);
    q.reject(p.id, { by: "user", at: "2026-12-12T09:00:00.000Z", reason: "x" });
    assert.throws(() => q.approve(p.id, { by: "maintainer", at: "2026-12-13T09:00:00.000Z", reason: "y" }), (e: unknown) => e instanceof ProposalError && e.code === "not_pending");
  });

  test("引擎不能自己批：决策人只能是用户或维护方", () => {
    const q = new ProposalQueue();
    const p = q.create(base);
    assert.throws(
      () => q.approve(p.id, { by: "engine" as never, at: "2026-12-12T09:00:00.000Z", reason: "自动通过" }),
      (e: unknown) => e instanceof ProposalError && e.code === "bad_decider",
    );
    assert.equal(q.list()[0]!.state, "pending");
  });
});

describe("提案队列：过期与落盘", () => {
  test("过了有效期仍未审：标记过期；没过期的与已审的不动", () => {
    const q = new ProposalQueue();
    const old = q.create(base);
    const fresh = q.create({ ...base, trigger: "另一条建议", expiresAt: "2027-01-01T00:00:00.000Z" });
    const approved = q.create({ ...base, trigger: "第三条", expiresAt: "2026-12-20T00:00:00.000Z" });
    q.approve(approved.id, { by: "user", at: "2026-12-11T11:00:00.000Z", reason: "ok" });

    q.expire("2026-12-26T00:00:00.000Z");
    const byId = (id: string) => q.list().find((p) => p.id === id)!;
    assert.equal(byId(old.id).state, "expired");
    assert.equal(byId(fresh.id).state, "pending");
    assert.equal(byId(approved.id).state, "approved", "已审的不受过期影响");
  });

  test("落盘再打开：状态与决定都还在", () => {
    const dir = mkdtempSync(join(tmpdir(), "proposals-"));
    const file = join(dir, "proposals.json");
    const q = new ProposalQueue();
    const p = q.create(base);
    q.approve(p.id, { by: "maintainer", at: "2026-12-12T09:00:00.000Z", reason: "证据够" });
    q.save(file);

    const reopened = ProposalQueue.open(file);
    const [got] = reopened.list();
    assert.deepEqual(got, q.list()[0] as Proposal);
    assert.equal(got!.state, "approved");
  });
});
