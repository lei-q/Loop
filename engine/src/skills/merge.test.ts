import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { ModelRequest, ModelResponse } from "../models/client.ts";
import type { SkillContent } from "./content.ts";
import { SkillManager } from "./manager.ts";
import { parseMerge, reviewSkillMerges } from "./merge.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const root = () => mkdtempSync(join(tmpdir(), "loop-skill-merge-"));

function content(over: Partial<SkillContent> = {}): SkillContent {
  return {
    name: "小红书搜索",
    description: "在小红书搜索关键词",
    app: "com.xingin.xhs",
    notes: "先点搜索框，再输入关键词。",
    steps: [{ primitive: "act.tap", target: { text: "搜索" } }],
    ...over,
  };
}

function fakeModel(text: string | { error: string }, calls: Array<{ role: string; req: ModelRequest }> = []) {
  return {
    async call(role: string, req: ModelRequest): Promise<ModelResponse> {
      calls.push({ role, req });
      if (typeof text !== "string") {
        return { ok: false, text: "", error: text.error, model: "fake", tokens: { input: 0, output: 0 }, cost: 0, latencyMs: 1, timedOut: false };
      }
      return { ok: true, text, error: null, model: "fake", tokens: { input: 100, output: 20 }, cost: 0.01, latencyMs: 1, timedOut: false };
    },
  } as never;
}

describe("curator LLM 合并 pass（P3）", () => {
  test("解析合并与改写建议；坏输出报错", () => {
    const parsed = parseMerge(
      JSON.stringify({
        merges: [{ keep: "xhs.a", absorbed: ["xhs.b", "xhs.c"], reason: "同一件事" }],
        rewrites: [{ id: "xhs.a", description: "新说明", notes: "新正文", reason: "过时" }],
      }),
    );
    assert.ok(typeof parsed !== "string");
    if (typeof parsed !== "string") {
      assert.deepEqual(parsed.merges, [{ keep: "xhs.a", absorbed: ["xhs.b", "xhs.c"], reason: "同一件事" }]);
      assert.equal(parsed.rewrites[0]!.description, "新说明");
      assert.equal(parsed.rewrites[0]!.notes, "新正文");
    }
    assert.equal(parseMerge("没有 JSON"), "没有找到 JSON 对象");
    assert.equal(parseMerge("{bad"), "没有找到 JSON 对象");
    assert.equal(parseMerge('{"merges": [not json}'), "JSON 格式不合法");
  });

  test("只读建议：不存在的 id、自己合并自己、置顶技能都被过滤；不修改技能库", async () => {
    const m = SkillManager.open(root());
    m.apply([{ op: "create", id: "xhs.a", content: content({ name: "搜索 A" }) }], { now: NOW, actor: "agent" });
    m.apply([{ op: "create", id: "xhs.b", content: content({ name: "搜索 B" }) }], { now: NOW, actor: "agent" });
    m.apply([{ op: "create", id: "xhs.pin", content: content({ name: "置顶技能" }), pinned: true }], { now: NOW, actor: "agent" });
    m.apply([{ op: "create", id: "xhs.user", content: content({ name: "人工技能" }) }], { now: NOW, actor: "user" });
    const calls: Array<{ role: string; req: ModelRequest }> = [];
    const text = JSON.stringify({
      merges: [
        { keep: "xhs.a", absorbed: ["xhs.b", "xhs.pin", "xhs.user", "missing"], reason: "重复" },
        { keep: "xhs.a", absorbed: ["xhs.a"], reason: "自己" },
        { keep: "missing", absorbed: ["xhs.a"], reason: "不存在" },
      ],
      rewrites: [
        { id: "xhs.a", description: "改后的说明", reason: "更清楚" },
        { id: "xhs.pin", description: "不该改", reason: "置顶" },
        { id: "missing", description: "不存在", reason: "不存在" },
      ],
    });
    const report = await reviewSkillMerges(m, { model: fakeModel(text, calls), now: NOW });
    assert.equal(report.dryRun, true);
    assert.equal(report.ran, true);
    assert.equal(report.cost, 0.01);
    assert.equal(calls[0]!.role, "learning");
    assert.match((calls[0]!.req.parts[0] as { text: string }).text, /xhs\.a/);
    assert.deepEqual(
      report.suggestions.map((s) => [s.kind, s.ids]),
      [["merge", ["xhs.a", "xhs.b"]], ["rewrite", ["xhs.a"]]],
    );
    // 只读：技能库没变
    assert.equal(m.get("xhs.a")!.content.description, "在小红书搜索关键词");
    assert.equal(m.get("xhs.b") !== null, true);
    assert.equal(m.usageOf("xhs.b")!.state, "candidate");
  });

  test("技能少于 2 条不调模型；模型失败返回 error 不抛异常", async () => {
    const m = SkillManager.open(root());
    m.apply([{ op: "create", id: "xhs.a", content: content() }], { now: NOW, actor: "agent" });
    const calls: Array<{ role: string; req: ModelRequest }> = [];
    const r = await reviewSkillMerges(m, { model: fakeModel("{}", calls), now: NOW });
    assert.equal(r.ran, false);
    assert.equal(calls.length, 0);
    m.apply([{ op: "create", id: "xhs.b", content: content({ name: "另一个" }) }], { now: NOW, actor: "agent" });
    const err = await reviewSkillMerges(m, { model: fakeModel({ error: "超时" }), now: NOW });
    assert.equal(err.ran, false);
    assert.equal(err.error, "超时");
  });
});
