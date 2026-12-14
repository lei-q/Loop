import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Scope } from "./events.ts";
import { createUlidFactory } from "./ulid.ts";
import { listScopes, readRun, readScopeStream, TrajectoryError, TrajectoryWriter, type EventDraft } from "./writer.ts";

const ACC: Scope = { kind: "account", account_id: "test-acc-1" };
const ACC2: Scope = { kind: "account", account_id: "test-acc-2" };
const USER: Scope = { kind: "user" };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "traj-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writer(): TrajectoryWriter {
  let t = Date.UTC(2026, 11, 8, 10, 0, 0);
  return new TrajectoryWriter({ root, now: () => t++, fsync: false });
}

function started(run_id: string, scope: Scope = ACC): EventDraft<"RunStarted"> {
  return {
    type: "RunStarted",
    run_id,
    scope,
    device_id: "dev-1",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: {
      trigger: "user",
      task_template: null,
      task_text: "在已打开页面私信聊天",
      mode: "learning",
      playbook_id: null,
      pending_action_id: null,
    },
  };
}

function executed(run_id: string, scope: Scope = ACC): EventDraft<"ActionExecuted"> {
  return {
    type: "ActionExecuted",
    run_id,
    scope,
    device_id: "dev-1",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: { ok: true, error: null, screen_changed: true, duration_ms: 120 },
  };
}

function finished(run_id: string, scope: Scope = ACC): EventDraft<"RunFinished"> {
  return {
    type: "RunFinished",
    run_id,
    scope,
    device_id: "dev-1",
    source: "execution",
    causation_id: null,
    subgoal_id: null,
    payload: { outcome: "fail", self_reported: "success", steps: 2, cost: 0, prelim_failure_tag: null },
  };
}

function groundTruth(run_id: string, scope: Scope = ACC): EventDraft<"GroundTruthRecorded"> {
  return {
    type: "GroundTruthRecorded",
    run_id,
    scope,
    device_id: null,
    source: "annotation",
    causation_id: null,
    subgoal_id: null,
    payload: { outcome: "fail", by: "A" },
  };
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof TrajectoryError && e.code === code);
}

describe("ULID", () => {
  test("26 位、同一毫秒内严格递增", () => {
    const next = createUlidFactory(() => 1_700_000_000_000);
    const ids = Array.from({ length: 1000 }, next);
    for (const id of ids) assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    const sorted = [...ids].sort();
    assert.deepEqual(ids, sorted);
    assert.equal(new Set(ids).size, ids.length);
  });
});

describe("追加事件", () => {
  test("按运行分配连续的 seq，并写到所属作用域", () => {
    const w = writer();
    const e1 = w.append(started("dm-01"));
    const e2 = w.append(executed("dm-01"));
    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);
    assert.equal(e1.schema_version, 1);
    assert.ok(e1.event_id < e2.event_id);
    assert.ok(existsSync(join(root, "account", "test-acc-1", "runs", "dm-01", "events.jsonl")));
    const { events, corruptLines } = readRun(root, ACC, "dm-01");
    assert.equal(corruptLines, 0);
    assert.deepEqual(events.map((e) => e.type), ["RunStarted", "ActionExecuted"]);
  });

  test("第一条事件必须是 RunStarted，且不能重复开始", () => {
    const w = writer();
    expectCode(() => w.append(executed("dm-02")), "run_not_started");
    w.append(started("dm-02"));
    expectCode(() => w.append(started("dm-02")), "run_already_started");
  });

  test("运行结束后只能追加人工记录", () => {
    const w = writer();
    w.append(started("dm-03"));
    w.append(finished("dm-03"));
    expectCode(() => w.append(executed("dm-03")), "run_finished");
    const gt = w.append(groundTruth("dm-03"));
    assert.equal(gt.seq, 3);
  });

  test("人工记录必须由 annotation 写入，其他事件不能冒充 annotation", () => {
    const w = writer();
    w.append(started("dm-04"));
    expectCode(() => w.append({ ...groundTruth("dm-04"), source: "execution" }), "source_mismatch");
    expectCode(() => w.append({ ...executed("dm-04"), source: "annotation" }), "source_mismatch");
  });

  test("拒绝未知的事件类型", () => {
    const w = writer();
    const bad = { ...executed("dm-05"), type: "Nope" } as unknown as EventDraft<"ActionExecuted">;
    expectCode(() => w.append(bad), "unknown_type");
  });
});

describe("作用域隔离", () => {
  test("同一次运行不能写进两个作用域，换一个写入方实例也不行", () => {
    const w = writer();
    w.append(started("run-x", ACC));
    expectCode(() => w.append(executed("run-x", ACC2)), "scope_mismatch");
    expectCode(() => w.append(executed("run-x", USER)), "scope_mismatch");
    const w2 = writer();
    expectCode(() => w2.append(executed("run-x", ACC2)), "scope_mismatch");
  });

  test("拒绝可能造成路径穿越的 ID", () => {
    const w = writer();
    expectCode(() => w.append(started("../evil")), "unsafe_id");
    expectCode(() => w.append(started("ok-run", { kind: "account", account_id: "../x" })), "unsafe_id");
    expectCode(() => w.append(started("..")), "unsafe_id");
  });

  test("blob 按内容去重，但不跨作用域共享", () => {
    const w = writer();
    const data = new TextEncoder().encode("<hierarchy/>");
    const a = w.putBlob(ACC, data, "xml");
    const b = w.putBlob(ACC, data, "xml");
    const c = w.putBlob(ACC2, data, "xml");
    assert.deepEqual(a, b);
    assert.equal(a.sha256, c.sha256);
    assert.equal(a.bytes, data.byteLength);
    assert.equal(readdirSync(join(root, "account", "test-acc-1", "blobs")).length, 1);
    assert.equal(readdirSync(join(root, "account", "test-acc-2", "blobs")).length, 1);
  });
});

describe("不属于运行的事件", () => {
  test("写入所属作用域的事件流，seq 为 null，不进入其他作用域", () => {
    const w = writer();
    const e = w.append({
      type: "PrimitiveAuthorized",
      run_id: null,
      scope: USER,
      device_id: null,
      source: "governance",
      causation_id: null,
      subgoal_id: null,
      payload: { primitive: "host.ffmpeg", risk_tier: "R0", purpose: "裁剪九宫格" },
    });
    assert.equal(e.seq, null);
    assert.equal(readScopeStream(root, USER).events.length, 1);
    assert.equal(readScopeStream(root, ACC).events.length, 0);
    assert.ok(existsSync(join(root, "user", "events.jsonl")));
    assert.deepEqual(listScopes(root), [USER]);
  });

  test("人工记录必须属于某次运行", () => {
    const w = writer();
    expectCode(() => w.append({ ...groundTruth("x"), run_id: null }), "annotation_needs_run");
  });
});

describe("崩溃恢复", () => {
  test("新写入方实例从磁盘接续 seq", () => {
    const w = writer();
    w.append(started("dm-06"));
    w.append(executed("dm-06"));
    const w2 = writer();
    assert.equal(w2.append(executed("dm-06")).seq, 3);
  });

  test("写了一半的行被跳过，后续事件从新行开始", () => {
    const w = writer();
    w.append(started("dm-07"));
    const file = join(root, "account", "test-acc-1", "runs", "dm-07", "events.jsonl");
    appendFileSync(file, '{"event_id":"01HALF","type":"ActionExe');
    const w2 = writer();
    const e = w2.append(executed("dm-07"));
    assert.equal(e.seq, 2);
    const { events, corruptLines } = readRun(root, ACC, "dm-07");
    assert.equal(corruptLines, 1);
    assert.deepEqual(events.map((x) => x.seq), [1, 2]);
    assert.ok(readFileSync(file, "utf8").endsWith("\n"));
  });

  test("已结束的运行在重启后仍然只接受人工记录", () => {
    const w = writer();
    w.append(started("dm-08"));
    w.append(finished("dm-08"));
    const w2 = writer();
    expectCode(() => w2.append(executed("dm-08")), "run_finished");
  });
});
