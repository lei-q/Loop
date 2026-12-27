import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { publicAssets } from "./assets";
import { Database } from "bun:sqlite";
import { PromptStore } from "./prompt-store";
import { promptEvidence, systemMessages } from "./prompt-evidence";
import { policies } from "./inventory";
import { assemble } from "../../prompts/assemble";
import { decompose } from "../../../shared/lens";
import { xhsGuide } from "../../operations/xhs-data";
import { fresh, update } from "./store";
import { localHead } from "./asset-review";
import { skillActions, skillSystem } from "../../prompts/phone-skill";

const catalog = publicAssets().filter((a) => a.prompt);
const find = (id: string) => catalog.find((a) => a.id === "prompt/" + id)!;
test("all built-in policies, phone actions and host instructions point to repository sources", () => {
  expect(new Set(catalog.map((a) => a.id)).size).toBe(catalog.length);
  for (const a of catalog) {
    expect(a.body.length).toBeGreaterThan(0);
    expect(a.body.length).toBeLessThanOrEqual(60000);
    expect(existsSync(join(import.meta.dir, "../../..", a.prompt!.source))).toBeTrue();
  }
  for (const [id, body] of Object.entries(policies)) expect(find(id).body).toBe(body);
  for (const [id, v] of Object.entries(xhsGuide)) expect(find("xhs.data." + id).body).toContain(v.hint);
  for (const id of [
    "host.browser",
    "host.translate",
    "host.sma",
    "tool.use_skill",
    "tool.run_skill",
    "tool.phone.tap",
    "tool.codex.render_motion",
    "console.intent",
    "console.skill",
  ])
    expect(find(id)).toBeDefined();
  for (const id of Object.keys(skillActions)) expect(find("phone.skill." + id).body).toBe(skillActions[id]);
});
test("Lens distinguishes templates from request messages, selected skills and late instructions", () => {
  const policy = assemble(
    {
      messages: [],
      accounts: [],
      context: "",
      skills: [],
      aiSkills: [{ id: "identity", name: "自定义", instructions: "来自技能", tools: [] }],
    },
    "full",
    true,
  );
  const body = {
    messages: [
      { role: "developer", content: policy.system },
      { role: "user", content: "私有上下文" },
    ],
  };
  const parts = decompose(
    body,
    policy.parts.map((p) => ({ ...p, kind: p.selected ? "技能" : "系统" })),
    true,
  );
  // The request includes local saved prompts. Compare it with the same effective
  // catalog Lens uses, keeping the separate repository-source tests above.
  const db = new Database(":memory:");
  const effective = new PromptStore(db).list(catalog);
  db.close();
  const rows = promptEvidence(parts, effective);
  expect(rows[0].status).toBe("正文一致");
  expect(rows.find((r) => r.part.kind === "技能")!.matches).toHaveLength(0);
  expect(systemMessages({ body })).toEqual([{ role: "developer", text: policy.system }]);
  expect(systemMessages({})).toEqual([]);
  expect(
    systemMessages({
      body: {
        system: [
          { type: "text", text: "一" },
          { type: "text", text: "二" },
        ],
      },
    }).map((x) => x.text),
  ).toEqual(["一", "二"]);
  const [variant, stats, again] = promptEvidence(
    [
      { ...parts[0], text: "历史版本" },
      { ...parts[0], text: undefined },
      { ...parts[0], kind: "补载" },
    ],
    effective,
  );
  expect(variant.status).toBe("正文有差异");
  expect(stats.status).toBe("指纹一致");
  expect(stats.text).toBeUndefined();
  expect(again.matches[0].id).toBe("prompt/identity");
});
test("anonymous phone requests and tools resolve by content, including variants", () => {
  const parts = decompose(
    {
      system: [skillSystem, "现场技能", skillActions["xhs.read_stats"]].join("\n\n"),
      tools: [{ function: { name: "use_skill", description: find("tool.phone.use_skill").body } }],
    },
    [],
    true,
  );
  const [system, tool] = promptEvidence(parts, catalog);
  expect(system.matches.map((a) => a.id)).toEqual(["prompt/phone.skill.base", "prompt/phone.skill.xhs.read_stats"]);
  expect(tool.matches[0].id).toBe("prompt/tool.phone.use_skill");
  expect(
    promptEvidence(
      decompose({ messages: [{ role: "user", content: find("host.browser").body + "\n{}" }] }, [], true),
      catalog,
      "sma_text",
    )[0].matches[0].id,
  ).toBe("prompt/host.browser");
});
test("a prompt candidate preserves the original, stale edits are rejected", () => {
  const state = fresh("qa"),
    base = find("phone.skill.xhs.read_stats");
  const action = {
    type: "asset",
    id: base.id,
    parent: base.rev,
    body: base.body + "\n验证",
    reason: "核对",
    checks: "模拟",
    author: "qa",
  };
  update(state, action, "qa");
  expect(localHead(state, base).body).toBe(action.body);
  expect(() => update(state, action, "qa")).toThrow();
  expect(find("phone.skill.xhs.read_stats").body).toBe(base.body);
});

test("context hints are identified separately from historical and user text", () => {
  const { body } = find("context.sma");
  const part = { id: "user · 1", chars: body.length, text: body, rev: "" };
  const [history, input, fact] = promptEvidence(
    ["历史", "用户原话", "任务上下文"].map((kind) => ({ ...part, kind })),
    catalog,
    "chat",
  );
  expect(history.context).toBeTrue();
  expect(input.matches).toHaveLength(0);
  expect(fact.matches[0].id).toBe("prompt/context.sma");
  expect(fact.context).toBeFalse();
});
