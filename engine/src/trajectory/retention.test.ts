import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Scope } from "./events.ts";
import { applyRetention, planRetention } from "./retention.ts";
import { TrajectoryWriter } from "./writer.ts";

/**
 * 轨迹保留（P3-6）：只删已结束且超期的运行；blob 按引用回收；处理账本不碰。
 */

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 13);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "retention-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writer(t: number): TrajectoryWriter {
  return new TrajectoryWriter({ root, now: () => t, fsync: false });
}

/** 写一次运行：开始、一屏观察（可带一张截图）、可选结束。 */
function writeRun(runId: string, t: number, opts: { finish?: boolean; png?: Uint8Array } = {}): { ref: { sha256: string; kind: "png" | "xml"; bytes: number } | null } {
  const w = writer(t);
  const scope = ACC;
  w.append({ type: "RunStarted", run_id: runId, scope, device_id: "d1", source: "execution", causation_id: null, subgoal_id: null, payload: { trigger: "user", task_template: null, task_text: "看设置", mode: "learning", playbook_id: null, pending_action_id: null } });
  const ref = opts.png ? w.putBlob(scope, opts.png, "png") : null;
  w.append({ type: "ObservationTaken", run_id: runId, scope, device_id: "d1", source: "execution", causation_id: null, subgoal_id: null, payload: { frame: ref, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: "com.demo", activity: "A", fingerprint: "fp", node_id: null, temp_page_id: null, screen_visible: true, skeleton_sketch: [1, 2] } as never });
  if (opts.finish !== false) {
    w.append({ type: "RunFinished", run_id: runId, scope, device_id: "d1", source: "execution", causation_id: null, subgoal_id: null, payload: { outcome: "success", self_reported: "success", steps: 1, cost: 0, prelim_failure_tag: null } });
  }
  return { ref };
}

describe("保留策略", () => {
  test("只删已结束且超期的运行；没结束的、近期的都留着", () => {
    writeRun("old-done", NOW - 40 * DAY, { finish: true });
    writeRun("old-unfinished", NOW - 40 * DAY, { finish: false });
    writeRun("recent", NOW - 1 * DAY, { finish: true });

    const plan = planRetention(root, { olderThanDays: 30, now: NOW });
    assert.deepEqual(plan.deletable.map((r) => r.runId), ["old-done"]);
    assert.deepEqual(plan.keptUnfinished.map((r) => r.runId), ["old-unfinished"]);
    assert.deepEqual(plan.keptRecent.map((r) => r.runId), ["recent"]);
  });

  test("执行清理：删运行、按引用回收 blob、不碰处理账本", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const shared = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
    const streamOnly = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 7, 7]);

    writeRun("old-done", NOW - 40 * DAY, { png });
    writeRun("recent", NOW - 1 * DAY, { png: shared });
    // 另一个旧运行也引用同一张图：删掉一个不能把图删了
    writeRun("old-done-2", NOW - 40 * DAY, { png: shared });
    // 作用域事件流里的引用也要保住（不属于任何运行的事件）
    {
      const w = writer(NOW - 40 * DAY);
      const ref = w.putBlob(ACC, streamOnly, "png");
      w.append({ type: "RunInterrupted", run_id: null, scope: ACC, device_id: null, source: "execution", causation_id: null, subgoal_id: null, payload: { last_seq: 0, detected_at: "2026-10-01T00:00:00.000Z", frame: ref } as never });
    }

    const ledger = join(root, "processed.json");
    writeFileSync(ledger, JSON.stringify({ "old-done": { at: "2026-10-01T00:00:00.000Z", admitted: true } }));

    const plan = planRetention(root, { olderThanDays: 30, now: NOW });
    assert.equal(plan.deletable.length, 2);
    const result = applyRetention(root, plan);

    assert.equal(result.runs, 2);
    assert.ok(!existsSync(join(root, "account/acc-1/runs/old-done")), "旧运行应删除");
    assert.ok(existsSync(join(root, "account/acc-1/runs/recent")), "近期运行保留");
    assert.ok(existsSync(join(root, "account/acc-1/blobs")));
    const blobsAfter = (name: string) => existsSync(join(root, "account/acc-1/blobs", name));
    const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
    assert.equal(blobsAfter(`${sha(png)}.png`), false, "只被旧运行引用的截图应删除");
    assert.equal(blobsAfter(`${sha(shared)}.png`), true, "仍被其他运行引用的截图必须保留");
    assert.equal(blobsAfter(`${sha(streamOnly)}.png`), true, "作用域事件流引用的截图必须保留");
    assert.ok(existsSync(ledger), "处理账本不受影响");
    assert.ok(result.blobs >= 1, "至少回收了一张截图");
  });
});
