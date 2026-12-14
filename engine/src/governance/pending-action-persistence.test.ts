import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Scope } from "../trajectory/events.ts";
import { TrajectoryWriter } from "../trajectory/writer.ts";
import { PrimitiveManifest, RuleBook, type Approval } from "./aggregates.ts";
import { classify, decide, type GuardContext, type GuardInput } from "./guard.ts";
import { PendingAction, TrajectoryPendingActions, type Intent } from "./pending-action.ts";

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
const USER: Approval = { by: "user", at: "2026-12-08T10:00:00.000Z" };
const ACC_A: Scope = { kind: "account", account_id: "acc-a" };
const ACC_B: Scope = { kind: "account", account_id: "acc-b" };
const SECRET = "周末一起去露营吗？我家在幸福路 88 号";

const ctx: GuardContext = {
  mode: "execution",
  stopAtCommit: false,
  autonomy: null,
  hasInverse: false,
  subgoalRequiresSocial: false,
  socialQuotaRemaining: 5,
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pending-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writer(): TrajectoryWriter {
  let t = T0;
  return new TrajectoryWriter({ root, now: () => t++, fsync: false });
}

function deviceDraft(id: string, scope: Scope = ACC_A, ttlMs?: number): PendingAction {
  const input: GuardInput = {
    primitive: "act.tap",
    channel: "L1",
    args: {},
    target: { text: "发送" },
    app: "com.xingin.xhs",
    activity: null,
    pageTexts: [],
    pageKind: "chat",
    inputFocused: false,
    targetKey: "dm:friend-1",
  };
  const intent: Intent = { content: SECRET, target: "dm:friend-1", location: "com.xingin.xhs/聊天页" };
  return PendingAction.create({
    id,
    decision: decide(classify(input, new RuleBook().rulesFor(input.app), new PrimitiveManifest()), input, ctx),
    input,
    scope,
    runId: "run-1",
    causationEventId: "01REQ",
    intent,
    hostReplay: null,
    now: T0,
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
}

function hostDraft(id: string): PendingAction {
  const m = new PrimitiveManifest();
  m.authorize({ name: "host.feishu.push", category: "host_external_send", purpose: "推送" }, USER);
  const input: GuardInput = {
    primitive: "host.feishu.push",
    channel: null,
    args: {},
    target: null,
    app: null,
    activity: null,
    pageTexts: [],
    pageKind: null,
    inputFocused: false,
    targetKey: "feishu:group-42",
  };
  const args = { group: "group-42", text: "分析结果" };
  return PendingAction.create({
    id,
    decision: decide(classify(input, new RuleBook().rulesFor(null), m), input, ctx),
    input,
    scope: { kind: "user" },
    runId: "run-9",
    causationEventId: "01REQ9",
    intent: { content: args.text, target: "feishu:group-42", location: "host.feishu.push" },
    hostReplay: { primitive: "host.feishu.push", args },
    now: T0,
  });
}

/** 递归列出目录下全部文件。 */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((f) => join(dir, f))
    .filter((p) => statSync(p).isFile());
}

describe("重启后恢复", () => {
  test("待确认的动作在重启后原样恢复", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    const pa = deviceDraft("pa-1");
    repo.save(pa);

    const after = TrajectoryPendingActions.load(root, writer());
    assert.deepEqual(after.loadProblems, []);
    const back = after.get("pa-1");
    assert.ok(back);
    assert.equal(back.status, "pending");
    assert.equal(back.intentHash, pa.intentHash);
    assert.equal(back.expiresAt, pa.expiresAt);
    assert.equal(back.causationEventId, "01REQ");
    assert.equal(back.kind, "device");
    assert.deepEqual(back.drainEvents(), [], "重建不应产生新事件");
    assert.equal(after.listPending(T0 + 1).length, 1);
  });

  test("确认后重启，仍可继续提交；提交后重启，状态为已提交", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    const pa = deviceDraft("pa-2");
    repo.save(pa);
    pa.confirm(USER, pa.intentHash, T0 + 10);
    repo.save(pa);

    const r2 = TrajectoryPendingActions.load(root, writer());
    const back = r2.get("pa-2")!;
    assert.equal(back.status, "confirmed");
    assert.deepEqual(back.toConfirmedContext(), { pendingActionId: "pa-2", primitive: "act.tap", targetKey: "dm:friend-1" });
    assert.equal(back.verifyBeforeSubmit(SECRET), true);
    back.markSubmitted();
    r2.save(back);

    assert.equal(TrajectoryPendingActions.load(root, writer()).get("pa-2")!.status, "submitted");
  });

  test("主机原语的重放参数在重启后仍然完整", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    repo.save(hostDraft("pa-h"));
    const back = TrajectoryPendingActions.load(root, writer()).get("pa-h")!;
    const next = back.confirm(USER, back.intentHash, T0 + 5);
    assert.deepEqual(next, {
      kind: "replay_host",
      pendingActionId: "pa-h",
      primitive: "host.feishu.push",
      args: { group: "group-42", text: "分析结果" },
    });
  });

  test("提交中断退回待确认后重启，退回原因保留，需要重新确认", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    const pa = deviceDraft("pa-3");
    pa.confirm(USER, pa.intentHash, T0 + 1);
    pa.returnToPending("interrupted");
    repo.save(pa);
    const back = TrajectoryPendingActions.load(root, writer()).get("pa-3")!;
    assert.equal(back.status, "pending");
    assert.equal(back.returnReason, "interrupted");
  });
});

describe("过期", () => {
  test("关机期间到期的动作，启动后批量过期并持久化", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    repo.save(deviceDraft("short", ACC_A, 60_000));
    repo.save(deviceDraft("long", ACC_A));

    const boot = TrajectoryPendingActions.load(root, writer());
    const expired = boot.expireDue(T0 + 61_000);
    assert.deepEqual(expired.map((p) => p.id), ["short"]);

    const again = TrajectoryPendingActions.load(root, writer());
    assert.equal(again.get("short")!.status, "expired");
    assert.deepEqual(again.listPending(T0 + 61_000).map((p) => p.id), ["long"]);
  });
});

describe("作用域隔离", () => {
  test("意图内容只写入所属平台账号的作用域", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    repo.save(deviceDraft("pa-a", ACC_A));
    repo.save(deviceDraft("pa-b", ACC_B));

    const inA = readFileSync(join(root, "account", "acc-a", "events.jsonl"), "utf8");
    assert.ok(inA.includes("pa-a") && !inA.includes("pa-b"));
    for (const f of filesUnder(join(root, "user"))) {
      assert.ok(!readFileSync(f, "utf8").includes(SECRET), `${f} 不应含有账号作用域的意图内容`);
    }
    const back = TrajectoryPendingActions.load(root, writer());
    assert.deepEqual(back.get("pa-a")!.scope, ACC_A);
    assert.deepEqual(back.get("pa-b")!.scope, ACC_B);
  });
});

describe("损坏的历史", () => {
  test("缺字段的创建事件不会中断加载，而是记入加载问题", () => {
    const repo = TrajectoryPendingActions.load(root, writer());
    repo.save(deviceDraft("good"));
    const bad = {
      event_id: "01BAD",
      schema_version: 1,
      type: "PendingActionCreated",
      run_id: null,
      seq: null,
      ts: new Date(T0).toISOString(),
      scope: ACC_A,
      device_id: null,
      source: "governance",
      causation_id: null,
      subgoal_id: null,
      payload: { pending_action_id: "bad", intent: { content: "x", target: "y", location: "z" }, expires_at: new Date(T0 + 1000).toISOString() },
    };
    appendFileSync(join(root, "account", "acc-a", "events.jsonl"), JSON.stringify(bad) + "\n");

    const back = TrajectoryPendingActions.load(root, writer());
    assert.ok(back.get("good"));
    assert.equal(back.get("bad"), undefined);
    assert.equal(back.loadProblems.length, 1);
    assert.equal(back.loadProblems[0]!.pendingActionId, "bad");
  });
});
