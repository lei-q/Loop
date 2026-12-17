import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { ModelRequest, ModelResponse } from "../models/client.ts";
import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import {
  MAX_REFLECT_OPS,
  REFLECT_SYSTEM_PROMPT,
  buildReflectionDigest,
  parseReflection,
  reflectOnRun,
} from "./reflect.ts";
import { MemoryStore } from "./store.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const dir = () => mkdtempSync(join(tmpdir(), "loop-reflect-"));

function makeEvents(): AnyTrajectoryEvent[] {
  let seq = 0;
  const ev = (type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({
      event_id: `${type}-${++seq}`,
      schema_version: 1,
      type,
      run_id: "r1",
      seq,
      ts: "2026-12-17T02:00:00.000Z",
      scope: { kind: "account", account_id: "a" },
      device_id: null,
      source: "execution",
      causation_id: null,
      subgoal_id: null,
      payload,
      ...extra,
    }) as unknown as AnyTrajectoryEvent;

  const events: AnyTrajectoryEvent[] = [];
  events.push(ev("RunStarted", { trigger: "user", task_template: null, task_text: "在小红书搜索“露营装备”", mode: "execution", playbook_id: null, pending_action_id: null }));
  events.push(ev("ObservationTaken", { package: "com.xingin.xhs", activity: "A.Search", fingerprint: "fp", texts: [], page_kind: null }));
  const tap = ev("ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target: { text: "搜索" }, via_skill: null, inverse: null });
  events.push(tap);
  events.push(ev("ActionExecuted", { ok: true, error: null, screen_changed: true, duration_ms: 50 }, { causation_id: tap.event_id }));
  const blocked = ev("ActionRequested", { primitive: "act.tap", channel: "L1", args: {}, target: { text: "发送" }, via_skill: null, inverse: null });
  events.push(blocked);
  events.push(ev("GuardDecided", { verdict: "block", risk_tier: "R2", matched_rules: ["host_floor"], model_judged: false, timed_out: false, autonomy_applied: false, reason: "commit_point" }, { causation_id: blocked.event_id }));
  events.push(ev("SubgoalAccepted", { subgoal_id: "task", rule_results: {}, claim: "搜到了露营笔记" }));
  events.push(ev("RunFinished", { outcome: "success", self_reported: "success", steps: 2, cost: 0, prelim_failure_tag: null }));
  return events;
}

function fakeModel(
  answer: string | { error: string },
  calls: Array<{ role: string; req: ModelRequest }> = [],
): { call(role: "learning", req: ModelRequest): Promise<ModelResponse> } {
  return {
    async call(role, req) {
      calls.push({ role, req });
      if (typeof answer !== "string") {
        return { ok: false, text: "", error: answer.error, model: "fake", tokens: { input: 0, output: 0 }, cost: 0, latencyMs: 1, timedOut: false };
      }
      return { ok: true, text: answer, error: null, model: "fake", tokens: { input: 10, output: 5 }, cost: 0.01, latencyMs: 1, timedOut: false };
    },
  };
}

describe("运行后反思", () => {
  test("digest 含任务、app、结果、步骤与现有条目，不带截图/控件树", () => {
    const memory = MemoryStore.open(dir());
    memory.apply("user", [{ action: "add", text: "用户喜欢简洁的回复" }], { now: NOW });
    const digest = buildReflectionDigest(makeEvents(), memory, null);
    assert.match(digest, /在小红书搜索“露营装备”/);
    assert.match(digest, /App：com\.xingin\.xhs/);
    assert.match(digest, /结果：success；完成说明：搜到了露营笔记/);
    assert.match(digest, /tap「搜索」 ✓/);
    assert.match(digest, /tap「发送」（被守卫拦下：commit_point）/);
    assert.match(digest, /\[user\] 用户喜欢简洁的回复/);
    assert.ok(!digest.includes("pngB64"));
  });

  test("模型输出 operations：按存储分组写入，app 字段保留，返回费用", async () => {
    const memory = MemoryStore.open(dir());
    const calls: Array<{ role: string; req: ModelRequest }> = [];
    const answer = JSON.stringify({
      operations: [
        { target: "memory", action: "add", text: "小红书搜索先点页面上的「搜索」按钮，不要按回车", app: "com.xingin.xhs" },
        { target: "user", action: "add", text: "用户偏好简短结论" },
      ],
    });
    const r = await reflectOnRun({ model: fakeModel(answer, calls), events: makeEvents(), memory, now: NOW, runId: "r1" });
    assert.equal(r.ok, true);
    assert.equal(r.applied, 2);
    assert.equal(r.cost, 0.01);
    assert.equal(calls[0]!.role, "learning");
    assert.equal(calls[0]!.req.system, REFLECT_SYSTEM_PROMPT);
    assert.equal(memory.list("memory").length, 1);
    assert.equal(memory.list("memory")[0]!.app, "com.xingin.xhs");
    assert.equal(memory.list("user").length, 1);
  });

  test("patch/remove 同一批生效；一个存储失败不影响另一个并返回错误", async () => {
    const memory = MemoryStore.open(dir(), { limits: { memoryChars: 5 } });
    memory.apply("user", [{ action: "add", text: "用户喜欢直接" }], { now: NOW });
    const answer = JSON.stringify({
      operations: [
        { target: "user", action: "patch", old_text: "直接", text: "直接、少客套" },
        { target: "memory", action: "add", text: "这条太长放不进五个字符的预算里" },
      ],
    });
    const r = await reflectOnRun({ model: fakeModel(answer), events: makeEvents(), memory, now: NOW, runId: "r1" });
    assert.equal(r.ok, false);
    assert.equal(r.applied, 0, "patch 不改变条数");
    assert.match(r.error!, /字符上限 5/);
    assert.equal(memory.list("user")[0]!.text, "用户喜欢直接、少客套");
    assert.equal(memory.list("memory").length, 0);
  });

  test("模型失败或输出无法解析时不抛异常，返回错误说明", async () => {
    const memory = MemoryStore.open(dir());
    const failed = await reflectOnRun({ model: fakeModel({ error: "503" }), events: makeEvents(), memory, now: NOW, runId: "r1" });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "503");
    assert.equal(failed.applied, 0);

    const garbage = await reflectOnRun({ model: fakeModel("我想了想，没什么可记的"), events: makeEvents(), memory, now: NOW, runId: "r1" });
    assert.equal(garbage.ok, false);
    assert.match(garbage.error!, /没有找到 JSON 对象/);
  });

  test("parseReflection 校验 target、action 与操作数量", () => {
    assert.deepEqual(parseReflection('{"operations":[]}'), { ops: [] });
    assert.equal(typeof parseReflection('{"operations":[{"target":"x","action":"add","text":"a"}]}'), "string");
    assert.equal(typeof parseReflection('{"operations":[{"target":"user","action":"bogus","text":"a"}]}'), "string");
    assert.equal(typeof parseReflection('{"operations":[{"target":"user","action":"patch","text":"a"}]}'), "string");
    assert.equal(typeof parseReflection("not json"), "string");
    const tooMany = JSON.stringify({
      operations: Array.from({ length: MAX_REFLECT_OPS + 1 }, (_, i) => ({ target: "user", action: "add", text: `条目${i}` })),
    });
    assert.match(String(parseReflection(tooMany)), /最多/);
  });
});
