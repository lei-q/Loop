import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildDiagnostic, renderDiagnostic, uploadDiagnostic, DiagnosticError, type DiagnosticPort } from "./diagnostics.ts";

/**
 * 诊断包（契约 §4.4、P2-12）：用户主动反馈的问题复现材料。
 * 与提案包的区别是「谁发起」：诊断包由用户发起，所以必须**先看全文再确认**，没确认一律不发。
 */

const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
  ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "run-1", seq, ts: "2026-12-11T10:00:00.000Z", scope: { kind: "account", account_id: "acc" }, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload }) as never;

function trajectory(task = "给 13800138000 发消息") {
  return [
    ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: task, mode: "learning", playbook_id: null, pending_action_id: null }),
    ev(2, "ObservationTaken", {
      frame: { sha256: "abc", kind: "png", bytes: 10 },
      frame_source: "adb",
      frame_age_ms: 0,
      tree: { sha256: "def", kind: "xml", bytes: 10 },
      tree_frame_skew_ms: null,
      package: "com.demo",
      activity: "A.Main",
      fingerprint: "fp1",
      node_id: null,
      temp_page_id: null,
      screen_visible: true,
    }),
    ev(3, "ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target: { text: "发送" }, via_skill: null, inverse: null }),
    ev(4, "ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 300 }),
    ev(5, "RunFinished", { outcome: "fail", self_reported: "unknown", steps: 5, cost: 0, prelim_failure_tag: "perception" }),
  ] as never[];
}

class FakeUpload implements DiagnosticPort {
  calls: unknown[] = [];
  async uploadDiagnostics(pkg: unknown): Promise<void> {
    this.calls.push(pkg);
  }
}

const at = (iso: string) => ({ by: "user" as const, at: iso });

describe("诊断包：打包与预览", () => {
  test("打包时去标识并剥掉截图；预览能看到全文的每一类事件", () => {
    const pkg = buildDiagnostic({ runId: "run-1", events: trajectory(), createdAt: "2026-12-11T10:00:00.000Z" });
    assert.equal(JSON.stringify(pkg).includes("13800138000"), false, "个人信息被清掉");
    assert.equal(JSON.stringify(pkg).includes("sha256"), false, "不带截图与控件树引用");
    assert.equal(pkg.redactions.phone, 1);

    const preview = renderDiagnostic(pkg);
    for (const type of ["RunStarted", "ObservationTaken", "ActionRequested", "ActionExecuted", "RunFinished"]) {
      assert.match(preview, new RegExp(type), `预览里缺少 ${type}`);
    }
    assert.match(preview, /\[手机号\]/, "预览里看得到替换标记");
  });

  test("预览是全文：事件几条就有几行，不截断", () => {
    const pkg = buildDiagnostic({ runId: "run-1", events: trajectory(), createdAt: "2026-12-11T10:00:00.000Z" });
    const lines = renderDiagnostic(pkg).split("\n").filter((l) => /^\d+\. /.test(l));
    assert.equal(lines.length, pkg.events.length);
  });
});

describe("诊断包：确认门禁", () => {
  test("没有确认：拒发，端口一次都不调", async () => {
    const pkg = buildDiagnostic({ runId: "run-1", events: trajectory(), createdAt: "2026-12-11T10:00:00.000Z" });
    const port = new FakeUpload();
    await assert.rejects(() => uploadDiagnostic(pkg, port, null), (e: unknown) => e instanceof DiagnosticError && e.code === "not_confirmed");
    assert.equal(port.calls.length, 0);
  });

  test("确认时间早于打包时间：说明没看过这一版，拒发", async () => {
    const pkg = buildDiagnostic({ runId: "run-1", events: trajectory(), createdAt: "2026-12-11T10:00:00.000Z" });
    const port = new FakeUpload();
    await assert.rejects(() => uploadDiagnostic(pkg, port, at("2026-12-11T09:00:00.000Z")), (e: unknown) => e instanceof DiagnosticError && e.code === "stale_confirmation");
    assert.equal(port.calls.length, 0);
  });

  test("确认有效：上传一次，传的就是预览过的那个包", async () => {
    const pkg = buildDiagnostic({ runId: "run-1", events: trajectory(), createdAt: "2026-12-11T10:00:00.000Z" });
    const port = new FakeUpload();
    await uploadDiagnostic(pkg, port, at("2026-12-11T10:05:00.000Z"));
    assert.equal(port.calls.length, 1);
    assert.equal(port.calls[0], pkg, "上传内容与用户确认的包是同一个对象");
  });
});
