import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  isValidSkillId,
  isValidSupportPath,
  parseSkillContent,
  validateSkillContent,
  type SkillContent,
} from "./content.ts";
import { SkillManager, planLifecycle, type SkillRecord, type SkillUsage } from "./manager.ts";

const NOW = Date.parse("2026-12-17T02:00:00.000Z");
const DAY = 86_400_000;
const root = () => mkdtempSync(join(tmpdir(), "loop-skills-"));

function content(over: Partial<SkillContent> = {}): SkillContent {
  return {
    name: "小红书进入通用设置",
    description: "从首页进入小红书的通用设置页（只读）",
    app: "com.xingin.xhs",
    notes: "先点「我」，再点菜单里的「设置」。\n坑：不要点开关。",
    steps: [
      { primitive: "act.tap", target: { content_desc: "我" } },
      { primitive: "act.tap", target: { text: "设置" } },
    ],
    ...over,
  };
}

describe("技能内容与路径校验", () => {
  test("合法内容通过；名称、说明、app、步骤原语与数量都会被检查", () => {
    assert.equal(validateSkillContent(content()), null);
    assert.match(validateSkillContent(content({ name: " " }))!, /名称/);
    assert.match(validateSkillContent(content({ description: "x".repeat(201) }))!, /说明/);
    assert.match(validateSkillContent(content({ app: "not a package" }))!, /app/);
    assert.equal(validateSkillContent(content({ app: null })), null);
    assert.match(
      validateSkillContent(content({ steps: [{ primitive: "host.shell" }] }))!,
      /不在技能白名单/,
    );
    assert.match(
      validateSkillContent(content({ steps: Array.from({ length: 41 }, () => ({ primitive: "act.tap" })) }))!,
      /步骤超过/,
    );
  });

  test("技能 id 与支持文件路径规则", () => {
    assert.equal(isValidSkillId("xhs.open-general-settings"), true);
    assert.equal(isValidSkillId("fix.xhs.ab12cd34"), true);
    assert.equal(isValidSkillId("XHS.Bad"), false);
    assert.equal(isValidSkillId("single"), false);
    assert.equal(isValidSkillId("a/b.c"), false);

    assert.equal(isValidSupportPath("references/notes.md"), true);
    assert.equal(isValidSupportPath("templates/form.txt"), true);
    assert.equal(isValidSupportPath("references/../x.md"), false);
    assert.equal(isValidSupportPath("notes/a.md"), false);
    assert.equal(isValidSupportPath("references/sub/a.md"), false);
    assert.equal(isValidSupportPath("/references/a.md"), false);
  });

  test("解析兼容旧的内置格式（步骤数组）", () => {
    const legacy = parseSkillContent(JSON.stringify([{ primitive: "act.tap" }]));
    assert.equal(legacy.steps.length, 1);
    assert.equal(legacy.name, "");
    const modern = parseSkillContent(JSON.stringify(content()));
    assert.equal(modern.name, "小红书进入通用设置");
    assert.throws(() => parseSkillContent("不是 JSON"), /JSON/);
  });
});

describe("技能管理：原子批处理与断言", () => {
  test("create 落盘、重新打开还在；候选状态；重复 create 拒绝", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    const r = m.apply([{ op: "create", id: "xhs.open-settings", content: content() }], { now: NOW, actor: "agent" });
    assert.equal(r.ok, true);
    assert.equal(r.changed, 1);
    assert.equal(r.version, m.get("xhs.open-settings")!.version);
    assert.equal(m.usageOf("xhs.open-settings")!.state, "candidate");
    assert.equal(m.list().length, 1);

    const dup = m.apply([{ op: "create", id: "xhs.open-settings", content: content() }], { now: NOW });
    assert.equal(dup.ok, false);
    assert.match(dup.error!, /已存在/);

    const reopened = SkillManager.open(dir);
    assert.equal(reopened.list().length, 1);
    assert.equal(reopened.get("xhs.open-settings")!.content.steps.length, 2);
    assert.ok(existsSync(join(dir, "skills", "xhs.open-settings", "skill.json")));
  });

  test("批处理有一步失败就整批不生效（不落盘）", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    const bad = m.apply(
      [
        { op: "create", id: "xhs.first", content: content() },
        { op: "patch", id: "xhs.first", old_text: "不存在的句子", new_text: "改成别的" },
      ],
      { now: NOW },
    );
    assert.equal(bad.ok, false);
    assert.match(bad.error!, /没有出现/);
    assert.equal(m.list().length, 0);
    assert.equal(existsSync(join(dir, "skills", "xhs.first")), false, "失败批处理不留下目录");

    const good = m.apply(
      [
        { op: "create", id: "xhs.first", content: content() },
        { op: "patch", id: "xhs.first", old_text: "不要点开关", new_text: "开关别动" },
      ],
      { now: NOW },
    );
    assert.equal(good.ok, true);
    assert.match(m.get("xhs.first")!.content.notes, /开关别动/);
  });

  test("patch 只在正文里匹配一次；edit 替换内容；pin 切换置顶", () => {
    const m = SkillManager.open(root());
    m.apply([{ op: "create", id: "xhs.edit", content: content() }], { now: NOW });
    const v1 = m.get("xhs.edit")!.version;
    m.apply([{ op: "patch", id: "xhs.edit", old_text: "设置", new_text: "通用设置" }], { now: NOW + 1 });
    const v2 = m.get("xhs.edit")!.version;
    assert.notEqual(v1, v2);
    assert.match(m.get("xhs.edit")!.content.notes, /通用设置/);

    const twice = m.apply([{ op: "patch", id: "xhs.edit", old_text: "点", new_text: "按" }], { now: NOW + 2 });
    assert.equal(twice.ok, false, "「点」出现多次应报歧义或零次");
    assert.match(twice.error!, /没有出现|出现 \d+ 次/);

    const edited = m.apply(
      [{ op: "edit", id: "xhs.edit", content: content({ name: "新名字", steps: [{ primitive: "act.back" }] }) }],
      { now: NOW + 3 },
    );
    assert.equal(edited.ok, true);
    assert.equal(m.get("xhs.edit")!.content.name, "新名字");
    assert.equal(m.get("xhs.edit")!.content.steps.length, 1);

    assert.equal(m.apply([{ op: "pin", id: "xhs.edit", pinned: true }], { now: NOW + 4 }).ok, true);
    assert.equal(m.get("xhs.edit")!.pinned, true);
  });

  test("支持文件：写/删 references 文件，非法路径拒绝", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    m.apply([{ op: "create", id: "xhs.files", content: content() }], { now: NOW });
    const ok = m.apply([{ op: "write_file", id: "xhs.files", path: "references/tips.md", content: "要点一\n要点二" }], { now: NOW });
    assert.equal(ok.ok, true);
    const file = join(dir, "skills", "xhs.files", "files", "references", "tips.md");
    assert.equal(readFileSync(file, "utf8"), "要点一\n要点二");

    const bad = m.apply([{ op: "write_file", id: "xhs.files", path: "../evil.md", content: "x" }], { now: NOW });
    assert.equal(bad.ok, false);

    assert.equal(m.apply([{ op: "remove_file", id: "xhs.files", path: "references/missing.md" }], { now: NOW }).ok, false);
    assert.equal(m.apply([{ op: "remove_file", id: "xhs.files", path: "references/tips.md" }], { now: NOW }).ok, true);
    assert.equal(existsSync(file), false);
  });

  test("归档只移动目录、不删除；置顶技能不能归档；只有维护方能删除", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    m.apply([{ op: "create", id: "xhs.arch", content: content() }], { now: NOW });

    const denied = m.apply([{ op: "delete", id: "xhs.arch" }], { now: NOW, actor: "agent" });
    assert.equal(denied.ok, false);
    assert.match(denied.error!, /只有维护方/);

    m.apply([{ op: "pin", id: "xhs.arch", pinned: true }], { now: NOW });
    const pinnedArchive = m.apply([{ op: "archive", id: "xhs.arch" }], { now: NOW, actor: "curator" });
    assert.equal(pinnedArchive.ok, false);
    assert.match(pinnedArchive.error!, /置顶/);

    m.apply([{ op: "pin", id: "xhs.arch", pinned: false }], { now: NOW });
    const archived = m.apply([{ op: "archive", id: "xhs.arch" }], { now: NOW, actor: "curator" });
    assert.equal(archived.ok, true);
    assert.equal(m.list().length, 0);
    assert.equal(m.usageOf("xhs.arch")!.state, "archived");
    assert.equal(existsSync(join(dir, "skills", "xhs.arch")), false);
    const archives = readdirSync(join(dir, ".archive"));
    assert.equal(archives.length, 1);
    assert.match(archives[0]!, /^xhs\.arch-/);

    const m2 = SkillManager.open(dir);
    m2.apply([{ op: "create", id: "xhs.del", content: content() }], { now: NOW });
    const del = m2.apply([{ op: "delete", id: "xhs.del" }], { now: NOW, actor: "maintainer" });
    assert.equal(del.ok, true);
    assert.equal(m2.get("xhs.del"), null);
    assert.equal(existsSync(join(dir, "skills", "xhs.del")), false);
  });

  test("账本记录每次变更，可按账本序号回滚（撤销 patch / 撤销 create）", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    const created = m.apply([{ op: "create", id: "xhs.ledger", content: content() }], { now: NOW });
    const patched = m.apply([{ op: "patch", id: "xhs.ledger", old_text: "不要点开关", new_text: "开关别动" }], { now: NOW + 1 });
    assert.ok(created.seqs && patched.seqs);
    const ledger = readFileSync(join(dir, ".ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { seq: number; op: string; before: string | null });
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0]!.op, "create");
    assert.equal(ledger[0]!.before, null);
    assert.notEqual(ledger[1]!.before, null);

    const undoPatch = m.rollback(patched.seqs![0]!, { now: NOW + 2 });
    assert.equal(undoPatch.ok, true);
    assert.match(m.get("xhs.ledger")!.content.notes, /不要点开关/);

    const undoCreate = m.rollback(created.seqs![0]!, { now: NOW + 3 });
    assert.equal(undoCreate.ok, true);
    assert.equal(m.get("xhs.ledger"), null);
    assert.equal(existsSync(join(dir, "skills", "xhs.ledger")), false);
    assert.equal(m.rollback(999, { now: NOW }).ok, false);
  });
});

describe("使用统计与生命周期", () => {
  test("recordOutcome 计数；候选第一次成功变生效；陈旧再成功也回到生效", () => {
    const m = SkillManager.open(root());
    m.apply([{ op: "create", id: "xhs.use", content: content() }], { now: NOW, actor: "agent" });
    assert.equal(m.usageOf("xhs.use")!.state, "candidate");
    const first = m.recordOutcome("xhs.use", { ok: true, at: NOW + 10 });
    assert.equal(first.state, "active");
    m.recordOutcome("xhs.use", { ok: false, at: NOW + 20 });
    const u = m.usageOf("xhs.use")!;
    assert.deepEqual([u.useCount, u.success, u.fail, u.lastOutcomeAt], [2, 1, 1, NOW + 20]);
    assert.equal(m.recordOutcome("nope", { ok: true, at: NOW }).ok, false);
  });

  test("planLifecycle：14 天 stale、30 天归档、置顶与人工技能不动、没用过先按创建时间", () => {
    const rec = (id: string, createdBy: SkillRecord["createdBy"], createdAt: number, pinned = false): SkillRecord => ({
      id,
      content: content(),
      version: "v-1",
      createdAt,
      updatedAt: createdAt,
      createdBy,
      pinned,
    });
    const usage = (u: Partial<SkillUsage>): SkillUsage => ({
      useCount: 1,
      lastUsedAt: NOW - 20 * DAY,
      success: 1,
      fail: 0,
      lastOutcomeAt: NOW - 20 * DAY,
      state: "active",
      ...u,
    });
    const records: SkillRecord[] = [
      rec("a.stale", "agent", NOW - 40 * DAY),
      rec("a.archive", "agent", NOW - 40 * DAY),
      rec("a.pinned", "agent", NOW - 60 * DAY, true),
      rec("a.user", "user", NOW - 60 * DAY),
      rec("a.fresh", "agent", NOW - 5 * DAY),
      rec("a.candidate-new", "agent", NOW - 5 * DAY),
      rec("a.candidate-old", "agent", NOW - 40 * DAY),
    ];
    const map = new Map<string, SkillUsage>([
      ["a.stale", usage({ lastUsedAt: NOW - 20 * DAY, lastOutcomeAt: NOW - 20 * DAY })],
      ["a.archive", usage({ lastUsedAt: NOW - 35 * DAY, lastOutcomeAt: NOW - 35 * DAY })],
      ["a.pinned", usage({ lastUsedAt: NOW - 60 * DAY })],
      ["a.user", usage({ lastUsedAt: NOW - 60 * DAY })],
      ["a.fresh", usage({ useCount: 0, lastUsedAt: null, state: "active" })],
      ["a.candidate-new", usage({ useCount: 0, lastUsedAt: null, state: "candidate" })],
      ["a.candidate-old", usage({ useCount: 0, lastUsedAt: null, state: "candidate" })],
    ]);
    const plan = planLifecycle(records, map, NOW);
    const byId = new Map(plan.map((t) => [t.id, t]));
    assert.deepEqual(byId.get("a.stale"), { id: "a.stale", from: "active", to: "stale", reason: "stale" });
    assert.deepEqual(byId.get("a.archive"), { id: "a.archive", from: "active", to: "archived", reason: "no_activity" });
    assert.equal(byId.has("a.pinned"), false);
    assert.equal(byId.has("a.user"), false, "人工技能不自动流转");
    assert.equal(byId.has("a.fresh"), false, "从未用过的 active 技能先不动");
    assert.equal(byId.has("a.candidate-new"), false);
    assert.deepEqual(byId.get("a.candidate-old"), {
      id: "a.candidate-old",
      from: "candidate",
      to: "archived",
      reason: "no_activity",
    });
  });

  test("manager.lifecycle：dryRun 不改状态；实跑会标记 stale 并归档旧技能", () => {
    const dir = root();
    const m = SkillManager.open(dir);
    m.apply([{ op: "create", id: "xhs.old", content: content() }], { now: NOW - 40 * DAY, actor: "agent" });
    m.apply([{ op: "create", id: "xhs.mid", content: content() }], { now: NOW - 40 * DAY, actor: "agent" });
    m.recordOutcome("xhs.mid", { ok: true, at: NOW - 20 * DAY });

    const dry = m.lifecycle(NOW, {}, true);
    assert.equal(dry.length, 2);
    assert.equal(m.get("xhs.old") !== null, true);
    assert.equal(m.usageOf("xhs.mid")!.state, "active");

    const live = m.lifecycle(NOW, {}, false);
    assert.equal(live.length, 2);
    assert.equal(m.get("xhs.old"), null, "过期候选已归档");
    assert.equal(m.usageOf("xhs.old")!.state, "archived");
    assert.equal(m.usageOf("xhs.mid")!.state, "stale");
    assert.equal(m.get("xhs.mid") !== null, true);
  });
});
