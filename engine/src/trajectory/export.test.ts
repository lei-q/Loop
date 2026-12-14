import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Scope } from "./events.ts";
import { exportRun } from "./export.ts";
import { readBlob, readRun, TrajectoryWriter } from "./writer.ts";

/**
 * 导出（P3-6）：把一次运行连同引用的截图/控件树打成自包含目录，能离线重放。
 * 导出目录沿用轨迹的目录结构，所以 readRun / readBlob 直接就能读。
 */

const ACC: Scope = { kind: "account", account_id: "acc-1" };
const NOW = Date.UTC(2026, 11, 13);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

let root: string;
let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "export-src-"));
  out = mkdtempSync(join(tmpdir(), "export-out-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
});

function seed(runId = "run-1"): { sha256: string; kind: "png" | "xml"; bytes: number } {
  const w = new TrajectoryWriter({ root, now: () => NOW, fsync: false });
  w.append({ type: "RunStarted", run_id: runId, scope: ACC, device_id: "d1", source: "execution", causation_id: null, subgoal_id: null, payload: { trigger: "user", task_template: null, task_text: "看设置", mode: "learning", playbook_id: null, pending_action_id: null } });
  const ref = w.putBlob(ACC, PNG, "png");
  w.append({ type: "ObservationTaken", run_id: runId, scope: ACC, device_id: "d1", source: "execution", causation_id: null, subgoal_id: null, payload: { frame: ref, frame_source: "adb", frame_age_ms: 0, tree: null, tree_frame_skew_ms: null, package: "com.demo", activity: "A", fingerprint: "fp", node_id: null, temp_page_id: null, screen_visible: true } as never });
  w.append({ type: "RunFinished", run_id: runId, scope: ACC, device_id: "d1", source: "execution", causation_id: null, subgoal_id: null, payload: { outcome: "success", self_reported: "success", steps: 1, cost: 0, prelim_failure_tag: null } });
  return ref;
}

describe("导出运行", () => {
  test("导出后能直接读回来，截图也在", () => {
    const ref = seed();
    const r = exportRun({ root, scope: ACC, runId: "run-1", outDir: out, now: () => NOW });
    assert.equal(r.events, 3);
    assert.equal(r.blobs, 1);
    assert.deepEqual(r.missing, []);

    const original = readRun(root, ACC, "run-1").events;
    const exported = readRun(out, ACC, "run-1").events;
    assert.deepEqual(exported.map((e) => e.event_id), original.map((e) => e.event_id), "事件逐条一致");
    assert.deepEqual(readBlob(out, ACC, ref), Buffer.from(PNG), "截图可读");

    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.runId, "run-1");
    assert.equal(manifest.events, 3);
    assert.equal(manifest.blobs, 1);
  });

  test("源目录缺截图：导出照样完成，但如实记下缺了哪张", () => {
    const ref = seed();
    rmSync(join(root, "account/acc-1/blobs", `${ref.sha256}.png`));
    const r = exportRun({ root, scope: ACC, runId: "run-1", outDir: out, now: () => NOW });
    assert.equal(r.events, 3);
    assert.equal(r.missing.length, 1);
    assert.equal(r.missing[0]!.sha256, ref.sha256);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.missingBlobs, 1);
    assert.ok(existsSync(join(out, "account/acc-1/runs/run-1/events.jsonl")));
  });

  test("运行不存在：明确报错", () => {
    assert.throws(() => exportRun({ root, scope: ACC, runId: "nope", outDir: out }), /找不到运行/);
  });
});
