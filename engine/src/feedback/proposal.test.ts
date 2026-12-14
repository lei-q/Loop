import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildProposal, replayCase, type ProposalCase } from "./proposal.ts";

/**
 * 提案包（契约 §4.4、P2-11）：技能 + 离线用例 + 运行统计，给维护方复核用。
 * 包里只带事件与文字，不带截图与控件树原件（人脸、聊天记录都在图里，去标识盖不住）；
 * 打完之后用 `replayCase` 自己跑一遍，跑不通的包不允许上传。
 */

const ev = (seq: number, type: string, payload: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "run-1", seq, ts: "2026-12-11T10:00:00.000Z", scope: { kind: "account", account_id: "acc" }, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload, ...over }) as never;

function run(opts: { outcome: "success" | "fail"; task: string; withBlob?: boolean; modelCalls?: number }) {
  const events: unknown[] = [
    ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: opts.task, mode: "learning", playbook_id: null, pending_action_id: null }),
    ev(2, "ObservationTaken", {
      frame: opts.withBlob ? { sha256: "abc", kind: "png", bytes: 10 } : null,
      frame_source: "adb",
      frame_age_ms: 0,
      tree: opts.withBlob ? { sha256: "def", kind: "xml", bytes: 10 } : null,
      tree_frame_skew_ms: null,
      package: "com.demo",
      activity: "A.Main",
      fingerprint: "fp1",
      node_id: null,
      temp_page_id: null,
      screen_visible: true,
    }),
  ];
  for (let i = 0; i < (opts.modelCalls ?? 1); i++) {
    events.push(ev(3 + i, "ModelCalled", { role: "execution_decision", model: "m", input_refs: opts.withBlob ? [{ sha256: "abc", kind: "png", bytes: 10 }] : [], input_summary: "", output: "好", tokens: { input: 1, output: 1 }, cost: 0, latency_ms: 10, timed_out: false }));
  }
  events.push(
    ev(20, "SubgoalStarted", { subgoal_id: "task", description: "做任务", acceptance_rules: [] }),
    ev(21, "SubgoalAccepted", { subgoal_id: "task", rule_results: { planner_claimed: true }, claim: "完成了" }),
    ev(22, "RunFinished", { outcome: opts.outcome, self_reported: "success", steps: 22, cost: 0, prelim_failure_tag: null }),
  );
  return events as never[];
}

const skill = { id: "skill-demo", version: "v-1", steps: [{ primitive: "act.tap", target: { text: "设置" } }] };
const judge = (events: readonly unknown[]) => {
  const fin = events.find((e) => (e as { type: string }).type === "RunFinished") as { payload: { outcome: string } } | undefined;
  return { pass: fin?.payload.outcome === "success" };
};

describe("提案包：打包", () => {
  test("两次运行（一成一败）：统计正确，包里有技能与预览", () => {
    const pkg = buildProposal({
      skill,
      runs: [
        { runId: "r1", events: run({ outcome: "success", task: "进设置看自动刷新" }), outcome: "success" },
        { runId: "r2", events: run({ outcome: "fail", task: "进设置看自动刷新" }), outcome: "fail" },
      ],
      createdAt: "2026-12-11T10:00:00.000Z",
    });
    assert.equal(pkg.schema, 1);
    assert.deepEqual(pkg.stats, { runs: 2, success: 1, failure: 1, modelCalls: 2 });
    assert.equal(pkg.cases.length, 2);
    assert.deepEqual(pkg.skill, skill);
    assert.match(pkg.preview, /skill-demo/);
    assert.match(pkg.preview, /2 次运行/);
  });

  test("个人信息在包里清掉：任务描述里的手机号不出现", () => {
    const pkg = buildProposal({ runs: [{ runId: "r1", events: run({ outcome: "success", task: "给 13800138000 发消息" }), outcome: "success" }], createdAt: "2026-12-11T10:00:00.000Z" });
    assert.equal(JSON.stringify(pkg).includes("13800138000"), false);
    assert.equal(pkg.stats.runs, 1);
  });

  test("截图与控件树引用被剥掉：包里没有 blob，离线用例只剩事件", () => {
    const pkg = buildProposal({ runs: [{ runId: "r1", events: run({ outcome: "success", task: "x", withBlob: true }), outcome: "success" }], createdAt: "2026-12-11T10:00:00.000Z" });
    const text = JSON.stringify(pkg);
    assert.equal(text.includes('"sha256"'), false, "没有任何 blob 引用");
    const obs = pkg.cases[0]!.events.find((e) => e.type === "ObservationTaken") as { payload: { frame: unknown; tree: unknown } };
    assert.equal(obs.payload.frame, null);
    assert.equal(obs.payload.tree, null);
  });

  test("没有技能也能打包（只提运行统计）", () => {
    const pkg = buildProposal({ runs: [{ runId: "r1", events: run({ outcome: "success", task: "x" }), outcome: "success" }], createdAt: "2026-12-11T10:00:00.000Z" });
    assert.equal(pkg.skill, undefined);
    assert.match(pkg.preview, /1 次运行/);
  });
});

describe("提案包：离线回放", () => {
  const pkgCase = (outcome: "success" | "fail"): ProposalCase => ({
    runId: "r1",
    events: run({ outcome, task: "x" }) as never,
    expected: { outcome },
  });

  test("用例与期望一致：回放通过", () => {
    assert.deepEqual(replayCase(pkgCase("success"), judge), { ok: true, reason: "回放结果与期望一致" });
    assert.equal(replayCase(pkgCase("fail"), judge).ok, true);
  });

  test("期望被改过（事件与期望对不上）：回放不通过", () => {
    const tampered = { ...pkgCase("success"), expected: { outcome: "fail" as const } };
    const r = replayCase(tampered, judge);
    assert.equal(r.ok, false);
    assert.match(r.reason, /不一致/);
  });
});
