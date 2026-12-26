import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { ModelRequest, ModelResponse } from "../../models/client.ts";
import type { SkillContent } from "../../skills/content.ts";
import { SkillManager } from "../../skills/manager.ts";
import type { AnyTrajectoryEvent } from "../../trajectory/events.ts";
import { ProcessedLedger } from "../evolver.ts";
import { ProposalQueue } from "../proposals.ts";
import { RESEARCH_SYSTEM_PROMPT, parseResearch, researchRun, unprocessedFailedRuns } from "./research.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}): AnyTrajectoryEvent {
  return {
    event_id: `e-${type}-${++seq}`,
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
  } as unknown as AnyTrajectoryEvent;
}

function failedRun(runId = "r1", trigger = "user", finished = true): AnyTrajectoryEvent[] {
  const events: AnyTrajectoryEvent[] = [
    ev("RunStarted", { trigger, task_template: null, task_text: "在小红书搜索“露营装备”", mode: "execution", playbook_id: null, pending_action_id: null }),
    ev("ObservationTaken", { package: "com.xingin.xhs", activity: "A.Search", fingerprint: "fp", texts: [], page_kind: null }),
    ev("SubgoalAccepted", { subgoal_id: "task", rule_results: {}, claim: "没找到结果" }),
  ];
  if (finished) events.push(ev("RunFinished", { outcome: "fail", self_reported: "fail", steps: 3, cost: 0.01, prelim_failure_tag: "app_gap" }));
  else events.push(ev("RunFinished", { outcome: "success", self_reported: "success", steps: 3, cost: 0.01, prelim_failure_tag: null }));
  return events.map((e) => ({ ...e, run_id: runId }) as AnyTrajectoryEvent);
}

function fakeModel(text: string | { error: string }, calls: Array<{ role: string; req: ModelRequest }> = []) {
  return {
    async call(role: "evolution", req: ModelRequest): Promise<ModelResponse> {
      calls.push({ role, req });
      if (typeof text !== "string") {
        return { ok: false, text: "", error: text.error, model: "fake", tokens: { input: 0, output: 0 }, cost: 0, latencyMs: 1, timedOut: false };
      }
      return { ok: true, text, error: null, model: "fake", tokens: { input: 100, output: 20 }, cost: 0.02, latencyMs: 1, timedOut: false };
    },
  };
}

function skillContent(): SkillContent {
  return {
    name: "小红书搜索",
    description: "在小红书搜索关键词（只读）",
    app: "com.xingin.xhs",
    notes: "先点搜索框输入关键词，再点页面上的「搜索」按钮。",
    steps: [{ primitive: "act.tap", target: { text: "搜索" } }],
  };
}

describe("研究输出解析", () => {
  test("合法输出：根因层级、可选补丁与可选提案", () => {
    const parsed = parseResearch(
      JSON.stringify({
        summary: "搜索按钮没被点中",
        rootCause: { layer: "execution", detail: "点击落空" },
        skillPatch: { skillId: "xhs.search", old_text: "点页面上的「搜索」按钮", new_text: "点键盘右下角的搜索图标" },
        proposal: { kind: "builtin_skill", summary: "建议内置搜索技能", trigger: "同类失败再出现 3 次" },
      }),
    );
    assert.ok(typeof parsed !== "string");
    if (typeof parsed !== "string") {
      assert.equal(parsed.layer, "execution");
      assert.equal(parsed.skillPatch?.skillId, "xhs.search");
      assert.equal(parsed.proposal?.kind, "builtin_skill");
      assert.equal(parsed.detail, "点击落空");
    }
  });

  test("没有补丁和提案（null）；未知层级/提案类型/非法 JSON 报错", () => {
    const bare = parseResearch('{"summary":"环境问题","rootCause":{"layer":"environment","detail":"登录过期"},"skillPatch":null,"proposal":null}');
    assert.ok(typeof bare !== "string" && bare.skillPatch === null && bare.proposal === null);
    assert.match(String(parseResearch("不是 JSON")), /JSON/);
    assert.match(String(parseResearch('{"summary":"x","rootCause":{"layer":"unknown"}}')), /未知的根因层级/);
    assert.match(
      String(parseResearch('{"summary":"x","rootCause":{"layer":"none"},"proposal":{"kind":"bad","summary":"s"}}')),
      /未知的提案类型/,
    );
    assert.match(String(parseResearch('{"rootCause":{"layer":"none"}}')), /summary/);
  });
});

describe("研究 worker：落点与 dryRun", () => {
  test("技能补丁经 SkillManager 生效（agent 身份）；提案进队列并落盘", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loop-research-"));
    const skills = SkillManager.open(join(dir, "skills"));
    skills.apply([{ op: "create", id: "xhs.search", content: skillContent() }], { now: NOW - 1000, actor: "user" });
    const queue = new ProposalQueue();
    const proposalFile = join(dir, "proposals.json");
    const calls: Array<{ role: string; req: ModelRequest }> = [];
    const answer = JSON.stringify({
      summary: "搜索按钮没被点中",
      rootCause: { layer: "execution", detail: "点击落空" },
      skillPatch: { skillId: "xhs.search", old_text: "点页面上的「搜索」按钮", new_text: "点键盘上的搜索图标" },
      proposal: { kind: "builtin_skill", summary: "建议内置搜索技能", trigger: "同类失败再出现 3 次" },
    });
    const r = await researchRun({
      model: fakeModel(answer, calls),
      events: failedRun(),
      now: NOW,
      runId: "r1",
      skills,
      proposals: { queue, file: proposalFile },
    });
    assert.equal(r.ok, true);
    assert.equal(r.layer, "execution");
    assert.equal(r.skillPatch, "applied");
    assert.ok(r.proposalId?.startsWith("pr-"));
    assert.equal(r.cost, 0.02);
    assert.equal(calls[0]!.role, "evolution");
    assert.equal(calls[0]!.req.system, RESEARCH_SYSTEM_PROMPT);
    assert.match(skills.get("xhs.search")!.content.notes, /键盘上的搜索图标/);
    assert.equal(queue.list().length, 1);
    const saved = JSON.parse(readFileSync(proposalFile, "utf8")) as unknown[];
    assert.equal(saved.length, 1);
  });

  test("dryRun 只返回结论，不改技能也不建提案；未知技能的补丁记为 failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loop-research-dry-"));
    const skills = SkillManager.open(join(dir, "skills"));
    skills.apply([{ op: "create", id: "xhs.search", content: skillContent() }], { now: NOW, actor: "user" });
    const beforeNotes = skills.get("xhs.search")!.content.notes;
    const queue = new ProposalQueue();
    const answer = JSON.stringify({
      summary: "根因",
      rootCause: { layer: "guard", detail: "误拦" },
      skillPatch: { skillId: "xhs.search", old_text: "点页面上的「搜索」按钮", new_text: "改掉" },
      proposal: { kind: "relax_rule", summary: "放宽搜索按钮拦截", trigger: "误拦 3 次" },
    });
    const dry = await researchRun({ model: fakeModel(answer), events: failedRun(), now: NOW, runId: "r1", skills, proposals: { queue, file: join(dir, "p.json") }, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.skillPatch, "skipped: dryRun");
    assert.equal(skills.get("xhs.search")!.content.notes, beforeNotes);
    assert.equal(queue.list().length, 0);

    const missing = JSON.stringify({
      summary: "根因",
      rootCause: { layer: "page", detail: "分支没覆盖" },
      skillPatch: { skillId: "xhs.nope", old_text: "不存在", new_text: "新" },
      proposal: null,
    });
    const r = await researchRun({ model: fakeModel(missing), events: failedRun(), now: NOW, runId: "r1", skills });
    assert.equal(r.ok, true);
    assert.match(r.skillPatch!, /^failed:/);
  });

  test("模型失败或输出无法解析：ok=false 且不抛异常", async () => {
    const r1 = await researchRun({ model: fakeModel({ error: "503" }), events: failedRun(), now: NOW, runId: "r1" });
    assert.deepEqual([r1.ok, r1.error], [false, "503"]);
    const r2 = await researchRun({ model: fakeModel("没什么可说的"), events: failedRun(), now: NOW, runId: "r1" });
    assert.equal(r2.ok, false);
    assert.match(r2.error!, /JSON/);
  });
});

describe("未研究的失败运行", () => {
  test("只列失败、未研究、非复验/提交的运行；台账去重；limit 生效", () => {
    const root = mkdtempSync(join(tmpdir(), "loop-research-scan-"));
    const write = (acc: string, runId: string, events: AnyTrajectoryEvent[]) => {
      const dir = join(root, "account", acc, "runs", runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    };
    write("a", "r-fail", failedRun("r-fail"));
    write("a", "r-ok", failedRun("r-ok", "user", false).map((e) =>
      e.type === "RunFinished" ? ({ ...e, payload: { ...e.payload, outcome: "fail", prelim_failure_tag: null } } as AnyTrajectoryEvent) : e,
    ));
    const shadow = failedRun("shadow");
    Object.assign(shadow[0]!.payload, { origin: "shadow" });
    write("a", "shadow", shadow);
    write("a", "compensation", failedRun("compensation", "compensation"));
    write("a", "r-reval", failedRun("r-reval", "revalidation"));
    write("a", "r-running", failedRun("r-running").filter((e) => e.type !== "RunFinished"));
    // r-ok 实际是 success，改回来
    const okPath = join(root, "account", "a", "runs", "r-ok", "events.jsonl");
    writeFileSync(
      okPath,
      readFileSync(okPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const e = JSON.parse(line) as { type: string; payload: Record<string, unknown> };
          if (e.type === "RunFinished") e.payload["outcome"] = "success";
          return JSON.stringify(e);
        })
        .join("\n") + "\n",
    );

    const ledgerFile = join(root, "research-processed.json");
    const ledger = ProcessedLedger.open(ledgerFile);
    const got = unprocessedFailedRuns(root, ledger, 5).map((c) => c.runId);
    assert.deepEqual(got, ["r-fail"]);

    const limited = unprocessedFailedRuns(root, ledger, 0);
    assert.deepEqual(limited, []);

    ledger.add("r-fail", true, NOW);
    assert.deepEqual(unprocessedFailedRuns(root, ProcessedLedger.open(ledgerFile), 5), []);
    assert.ok(existsSync(ledgerFile));
  });
});
