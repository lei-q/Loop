import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { KnowledgeStore } from "../knowledge/store.ts";
import { playbookState } from "../knowledge/playbook.ts";
import { IdleRevalidation, type RevalidationJob } from "./revalidation.ts";

/**
 * 空闲复验（契约 §18.5、P2-14）：用户空闲时把候选知识重新跑一遍只读路径，结果走同一套回写。
 * 引擎只管窗口判断、预算、顺序与中止；真正跑任务的是注入的 runner（只读、停提交点前）。
 */

const job = (id: string): RevalidationJob => ({ playbookId: id, taskText: `跑 ${id}` });
const win = (start: number, end: number) => [{ start, end }];

function setup(opts: { windows?: Array<{ start: number; end: number }>; now?: number; max?: number; results?: Record<string, "success" | "fail"> } = {}) {
  const recorded: Array<{ id: string; ok: boolean }> = [];
  const ran: string[] = [];
  const reval = new IdleRevalidation({
    windows: async () => opts.windows ?? win(0, 1_000),
    now: () => opts.now ?? 100,
    maxPerWindow: opts.max ?? 3,
    runner: async (j) => {
      ran.push(j.playbookId);
      return opts.results?.[j.playbookId] ?? "success";
    },
    record: (id, ok) => recorded.push({ id, ok }),
  });
  return { reval, recorded, ran };
}

describe("空闲复验：窗口与预算", () => {
  test("没有空闲窗口：一个都不跑", async () => {
    const { reval, ran } = setup({ windows: [] });
    const r = await reval.run("dev-1", [job("a")], new AbortController().signal);
    assert.deepEqual([r.attempted.length, r.stoppedBy], [0, "no_window"]);
    assert.deepEqual(ran, []);
  });

  test("当前时刻不在窗口内：不跑", async () => {
    const { reval, ran } = setup({ windows: win(500, 900), now: 100 });
    const r = await reval.run("dev-1", [job("a")], new AbortController().signal);
    assert.equal(r.stoppedBy, "no_window");
    assert.deepEqual(ran, []);
  });

  test("窗口内按预算跑：每次最多 N 个，剩下的留给下一个窗口", async () => {
    const { reval, ran } = setup({ max: 2 });
    const r = await reval.run("dev-1", [job("a"), job("b"), job("c")], new AbortController().signal);
    assert.deepEqual(ran, ["a", "b"]);
    assert.equal(r.stoppedBy, "budget");
  });

  test("全部跑完：stoppedBy done", async () => {
    const { reval } = setup({ max: 5 });
    const r = await reval.run("dev-1", [job("a")], new AbortController().signal);
    assert.deepEqual([r.succeeded, r.stoppedBy], [["a"], "done"]);
  });
});

describe("空闲复验：结果与中止", () => {
  test("成功与失败都记回同一套回写", async () => {
    const { reval, recorded } = setup({ results: { a: "success", b: "fail" } });
    await reval.run("dev-1", [job("a"), job("b")], new AbortController().signal);
    assert.deepEqual(recorded, [{ id: "a", ok: true }, { id: "b", ok: false }]);
  });

  test("被中止：正在跑的不记，后面的不跑", async () => {
    const ctrl = new AbortController();
    const { reval, ran, recorded } = setup();
    const p = reval.run("dev-1", [job("a"), job("b")], ctrl.signal);
    ctrl.abort();
    const r = await p;
    assert.deepEqual([r.attempted.length, r.stoppedBy], [0, "aborted"]);
    assert.deepEqual([ran, recorded], [[], []]);
  });

  test("复验结果能改变知识状态：三次成功把候选推到可信", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reval-"));
    const store = KnowledgeStore.open(dir);
    const APP = "com.demo";
    store.admit(
      {
        app: APP,
        nodes: [
          { id: "home", name: "首页", kind: null, fingerprints: [], deepLink: null, isHome: true, lastVerifiedVersion: null },
          { id: "next", name: "下一页", kind: null, fingerprints: [], deepLink: null, isHome: false, lastVerifiedVersion: null },
        ],
        playbooks: [{ id: "pb-1", app: APP, template: "跑 {参数}", steps: [{ from: "home", to: "next", action: { primitive: "act.tap", args: {}, target: { text: "下一步" } } }] }],
      },
      { source: "exploration", runId: null, judged: "dual_judge" },
      0,
    );
    let n = 0;
    const reval = new IdleRevalidation({
      windows: async () => win(0, 10_000),
      now: () => 100,
      maxPerWindow: 3,
      runner: async () => "success",
      // 与复用回写同一条路径：给已有的流程记一次运行核对通过
      record: (id, ok) => store.admit({ app: APP, playbookOutcomes: [{ playbookId: id, success: ok }] }, { source: "reuse", runId: `reval-${n++}`, judged: ok ? "run_verified" : "none" }, 100 + n),
    });
    assert.equal(playbookState(KnowledgeStore.open(dir).playbook("pb-1")!, 100), "candidate");
    for (let i = 0; i < 3; i++) await reval.run("dev-1", [job("pb-1")], new AbortController().signal);
    assert.equal(playbookState(KnowledgeStore.open(dir).playbook("pb-1")!, 100), "trusted", "三次复验成功 → 可信");
  });
});
