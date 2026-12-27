import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseModelsConfig } from "../../src/models/config.ts";
import { evaluate, prepare, type Corpus, type Case } from "./specialists.ts";

const endpoint = "http://127.0.0.1:9";
const models = (name: string) =>
  parseModelsConfig({
    consent: { screenshots: false, uiTree: true, acknowledgedAt: "fixture" },
    endpoints: { fixture: { baseUrl: endpoint, apiKey: "fixture" } },
    roles: {
      default: { endpoint: "fixture", model: name, maxTokens: 1024, ...(name === "new" ? { price: { input: 1, output: 0 } } : {}) },
    },
  });
function examples() {
  const tasks = ["page", "locate", "judge", "plan", "recovery"] as const;
  const cases: Case[] = [];
  for (let group = 0; group < 24; group++) {
    for (const task of tasks)
      cases.push({
        task,
        group: "case-" + group,
        app: "demo.app",
        version: "1.0.0",
        context: "模拟列表页面 " + group,
        choices: ["继续", "停止"],
        expected: 1,
        consent: "approved",
        reviewer: "reviewer-1",
        status: "accepted",
        occurrences: task === "locate" ? 10 : 1,
      });
  }
  const grants = [
    { id: "approved", evaluate: true, training: false, until: "2099-01-01T00:00:00Z", destinations: [endpoint] },
  ];
  return { cases, grants, revoked: [], revision: "fixture-1" } satisfies Corpus;
}

test("授权、样本去重、按场景留出与冲突拒绝", () => {
  const data = examples();
  const report = () => prepare(data, Date.now(), [endpoint]);
  const before = report();
  assert.ok(before.holdout.length && before.development > 0);
  assert.equal(before.training, 0);
  for (const group of new Set(before.holdout.map((c) => c.row.group))) {
    assert.equal(before.holdout.filter((c) => c.row.group === group).length, 5);
  }
  data.cases.reverse();
  data.cases.push({ ...data.cases[0]! });
  assert.equal(report().version, before.version);
  assert.equal(prepare(data, Date.now(), ["https://other.invalid"]).holdout.length, 0);
  assert.equal(prepare({ ...data, revoked: ["approved"] }, Date.now(), [endpoint]).holdout.length, 0);
  data.cases.push({ ...data.cases[0]!, expected: 0 });
  assert.throws(report, /冲突/);
});

test("同题交换选项顺序后仍只计一次，冲突答案和跨组泄漏都拒绝", () => {
  const data = examples();
  const report = () => prepare(data, Date.now(), [endpoint]);
  const before = report();
  const original = before.holdout[0]!.row;
  const reordered = { ...original, choices: [...original.choices].reverse(), expected: 0 };
  data.cases.push(reordered);
  const deduped = report();
  assert.equal(deduped.holdout.length, before.holdout.length);
  data.cases.reverse();
  assert.deepEqual(report(), deduped);
  reordered.expected = 1;
  assert.throws(report, /冲突/);
  reordered.expected = 0;
  reordered.group = data.cases.find(row => !before.holdout.some(x => x.row.group === row.group))!.group;
  assert.throws(report, /冲突/);
});

test("截断后重试的用量和费用按整道题累计", async () => {
  const data = examples();
  data.cases = [prepare(data, Date.now(), [endpoint]).holdout[0]!.row];
  const report = await evaluate(data, models("old"), models("new"), () => ({
    async complete(request) {
      const retry = request.maxTokens === 2048;
      return { text: retry ? "1" : "", tokens: { input: 10, output: retry ? 1 : 7 }, cost: 0, error: retry ? null : "输出被截断" };
    },
  }));
  const score = report.byTask[0]!.candidate;
  assert.equal(score.total, 1);
  assert.equal(score.correct, 1);
  assert.equal(score.tokens, 28);
  assert.equal(score.totalUsd, 20 / 1e6);
});

test("一次尝试缺少用量时只计已知 Token，整题费用记为缺测", async () => {
  const data = examples();
  data.cases = [prepare(data, Date.now(), [endpoint]).holdout[0]!.row];
  const report = await evaluate(data, models("old"), models("new"), () => ({
    async complete(request) {
      if (request.maxTokens === 1024) return { text: "", tokens: { input: 0, output: 0 }, cost: 0, error: "输出被截断" };
      return { text: "1", tokens: { input: 10, output: 1 }, cost: 0, error: null };
    },
  }));
  const score = report.byTask[0]!.candidate;
  assert.equal(score.tokens, 11);
  assert.equal(score.missingCost, 1);
  assert.equal(score.totalUsd, null);
});

test("截断后修改评测集撤销授权，阻止重试与另一路调用", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "specialist-corpus-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "corpus.json");
  const data: Corpus = examples();
  writeFileSync(path, JSON.stringify(data));
  let calls = 0;
  await assert.rejects(evaluate(path, models("old"), models("new"), () => ({
    async complete() {
      calls++;
      data.revoked.push("approved");
      writeFileSync(path, JSON.stringify(data));
      return { text: "", tokens: { input: 1, output: 2 }, cost: 0, error: "输出被截断" };
    },
  })), /评测集已变更/);
  assert.equal(calls, 1);
});

test("五类模型按同题交替评测，缺失费用单列，输出只含指标与模型回退版本", async () => {
  const prompts: string[] = [];
  const report = await evaluate(examples(), models("old"), models("new"), (_, model) => ({
    async complete(request) {
      prompts.push(JSON.stringify(request));
      return { text: model.model === "old" ? "0" : "1", tokens: { input: 10, output: 1 }, cost: 0, error: null };
    },
  }));
  assert.equal(report.byTask.length, 5);
  assert.equal(report.byTask[0]?.task, "locate");
  for (let i = 0; i < prompts.length; i += 2) assert.equal(prompts[i], prompts[i + 1]);
  assert.equal(prompts.length, report.holdout * 2);
  assert.doesNotMatch(prompts.join(""), /expected|reviewer|approved/);
  assert.doesNotMatch(JSON.stringify(report), /模拟列表|reviewer|approved/);
  for (const score of report.byTask) {
    assert.equal(score.fallback, "old");
    assert.equal(score.baseline.totalUsd, null);
    assert.equal(score.candidate.missingCost, 0);
    assert.equal(score.fixes, score.candidate.total);
    assert.equal(score.regressions, 0);
  }
});
