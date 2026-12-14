import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TrajectoryWriter } from "../trajectory/writer.ts";
import { recordObservation } from "./observation-record.ts";
import { RunRecorder } from "./run.ts";

test("观察的控件树与截图作为 blob 存入运行所属作用域，事件只保存引用", () => {
  const root = mkdtempSync(join(tmpdir(), "obsrec-"));
  try {
    const w = new TrajectoryWriter({ root, fsync: false });
    const rec = RunRecorder.start(w, {
      type: "RunStarted",
      run_id: "r1",
      scope: { kind: "account", account_id: "acc-1" },
      device_id: "dev-1",
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload: { trigger: "user", task_template: null, task_text: "t", mode: "learning", playbook_id: null, pending_action_id: null },
    });
    const e = recordObservation(
      rec,
      {
        package: "com.xingin.xhs",
        activity: "A",
        fingerprint: "abc",
        texts: [],
        inputFocused: false,
        composerText: null,
        pageKind: null,
        raw: { treeXml: "<hierarchy/>", png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      },
      null,
    );
    assert.ok(e.type === "ObservationTaken");
    if (e.type !== "ObservationTaken") return;
    assert.equal(e.payload.tree?.kind, "xml");
    assert.equal(e.payload.frame?.kind, "png");
    const blobs = join(root, "account", "acc-1", "blobs");
    assert.ok(existsSync(join(blobs, `${e.payload.tree!.sha256}.xml`)));
    assert.ok(existsSync(join(blobs, `${e.payload.frame!.sha256}.png`)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
