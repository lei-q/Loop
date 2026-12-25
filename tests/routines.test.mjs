// node --experimental-strip-types --test tests/routines.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { asPatch, compile, copy, defaults, newRow, presets, pure, valid } from "../src/loop/routines/model.ts";
import { intent, isRoutine, endOfWeek, suggest, recommend, proposePlan } from "../src/loop/routines/intent.ts";

const row = (id, platform = "xhs") => ({ ...newRow(platform), id, handle: "@" + id, phone: id });
const job = (skill, params = {}, schedule = "at 09:00") => ({
  id: skill,
  skill,
  schedule,
  enabled: true,
  trust: "auto",
  params,
});
const food = {
  ...row("美食号"),
  status: "ok",
  jobs: [
    job("xhs.warmup", { topics: ["美食"], like: true, run_seconds: 900 }),
    job("xhs.reply_comments", { limit: 8 }, "every 2h"),
  ],
};
const tea = { ...row("茶饮"), topic: "红茶、乌龙" };
const kitten = { ...row("小猫"), jobs: [job(pure, { run_seconds: 600 })] };
const dy = row("抖音号", "douyin");
const rows = [food, tea, kitten, dy];

test("templates only copy portable values and resolve topics per account", () => {
  const template = copy(food);
  assert.deepEqual(template.rules, {
    browse: { schedule: "at 09:00", seconds: 900 },
    reply: { schedule: "every 2h", count: 8 },
  });
  const edits = compile(tea, { ids: [tea.id], patch: asPatch(template) }).edits;
  assert.deepEqual(edits[0], {
    skill: "xhs.warmup",
    enabled: true,
    schedule: "at 09:00",
    seconds: 900,
    topics: ["红茶", "乌龙"],
  });
  assert.equal(edits[1].trust, undefined);
  assert.equal(compile(kitten, { ids: [kitten.id], patch: asPatch(template) }).edits[0].skill, pure);
  assert.deepEqual(compile(dy, { ids: [dy.id], patch: asPatch(presets[3]) }).edits, [
    { skill: "douyin.profile_sync", enabled: true, schedule: "at 09:00" },
  ]);
});
test("copy with exceptions is a preview scoped to the selected accounts", () => {
  const text = "这几个新号都按照美食号的方式维护，但是先不要回复评论。";
  assert.ok(isRoutine(text));
  const d = intent(text, rows, presets, [tea.id, kitten.id]);
  assert.deepEqual(d.ids, [tea.id, kitten.id]);
  assert.equal(d.patch.reply, null);
  assert.deepEqual(
    compile(tea, d).edits.map((e) => e.skill),
    ["xhs.warmup"],
  );
  assert.equal(tea.jobs.length, 0);
});
test("relative changes preserve unrelated work and use each target's duration", () => {
  const text = "所有新号的浏览时间都减半。";
  assert.ok(isRoutine(text));
  const d = intent(text, rows, presets);
  assert.ok(!d.ids.includes(food.id));
  assert.deepEqual(compile(tea, d).edits, []);
  assert.equal(compile(kitten, d).edits[0].seconds, 300);
  const more = "这个号最近评论比较多，检查得勤一点。";
  assert.ok(isRoutine(more));
  const reply = intent(more, rows, presets, [], food.id);
  assert.deepEqual(reply.ids, [food.id]);
  assert.deepEqual(compile(food, reply).edits, [
    { skill: "xhs.reply_comments", schedule: "every 1h", count: 8, enabled: true },
  ]);
});
test("travel mode, default onboarding and same-name ambiguity", () => {
  const text = "这周出差，所有账号只做基础维护。";
  const d = intent(text, rows, presets);
  const until = endOfWeek(480, Date.parse("2026-12-27T15:59:30Z"));
  assert.equal(until, Date.parse("2026-12-27T16:00:00Z"));
  assert.deepEqual(
    compile(food, d, until).edits.map((e) => e.enabled),
    [false, false],
  );
  assert.equal(compile(dy, d, until).edits.length, 0);
  const next = "以后新增的小红书账号都默认用这套方案。";
  assert.ok(isRoutine(next));
  const plan = intent(next, rows, presets, [], food.id);
  assert.equal(plan.saveDefault, "xhs");
  assert.deepEqual(plan.ids, []);
  assert.deepEqual(plan.template, copy(food));
  const duplicate = { ...food, id: "other" };
  assert.equal(intent("所有账号都按照美食号的方式维护", [...rows, duplicate], presets).ids.length, 0);
});
test("an unchanged plan creates no job, paused jobs stay paused after resume", () => {
  assert.deepEqual(compile(food, { ids: [food.id], patch: copy(food).rules }).edits, []);
  const stopped = { ...food, jobs: food.jobs.map((j) => ({ ...j, enabled: false })) };
  stopped.hold = { jobs: [stopped.jobs[1]], review: null, until: null };
  assert.deepEqual(
    compile(stopped, { ids: [food.id], mode: "resume" }).edits.map((e) => e.skill),
    ["xhs.reply_comments"],
  );
  assert.equal(valid("check", { schedule: "at 24:00" }), false);
  assert.equal(valid("stats", { ...defaults.stats, count: 51 }), false);
});
test("suggestions require recurring evidence and never turn on paused work", () => {
  const now = Date.parse("2026-12-26T14:00:00Z");
  const activity = [1, 2, 3].map((d) => [food.id, now - 3600000 - d * 86400000]);
  const proposals = suggest({ rows, activity }, () => 480, now);
  assert.deepEqual(
    proposals.map((p) => p.draft.ids),
    [[tea.id], [dy.id], [food.id]],
  );
  assert.match(proposals[2].body, /20:00–22:00/);
  assert.deepEqual(
    suggest({ rows: [food], activity: activity.slice(1) }, () => 480, now),
    [],
  );
});

test("daily proposals respect each account's goal, capabilities and approval settings", () => {
  const leads = { ...tea, goal: "让更多顾客通过评论咨询" };
  const manual = { ...leads, jobs: [job("xhs.reply_comments", {}, "manual")] };
  const stopped = { ...leads, jobs: [{ ...job("xhs.reply_comments"), enabled: false }] };
  const d = proposePlan([leads, dy], [leads.id, dy.id]);
  const proposed = compile(leads, d).edits;
  assert.ok(proposed.some(e => e.skill === "review"));
  assert.ok(proposed.some(e => e.skill === "xhs.reply_comments" && !("trust" in e)));
  assert.deepEqual(compile(dy, d).edits.map(e => e.skill), ["douyin.profile_sync"]);
  assert.equal(recommend(manual).patch.reply, undefined);
  assert.equal(recommend(stopped).patch.reply, undefined);
  assert.deepEqual(recommend({ ...leads, status: "bad" }).patch, {});
  assert.deepEqual(recommend({ ...leads, platform: "unknown" }).patch, {});
  assert.equal(leads.jobs.length, 0);
});
test("chat proposals use a scoped preview and temporary observation preserves unrelated work", () => {
  const text = "请帮我把这个号运营起来，主要为了引流";
  assert.ok(isRoutine(text));
  const d = intent(text, rows, presets, [tea.id]);
  assert.deepEqual(d.ids, [tea.id]);
  assert.equal(d.recommendation, true);
  assert.ok(compile(tea, d).edits.some(e => e.skill === "xhs.reply_comments"));
  const r = { ...food, jobs: [...food.jobs, job("xhs.read_stats")] };
  const watch = intent("这个号先观察一周，不要主动互动", [r], presets, [r.id]);
  assert.equal(watch.sevenDays, true);
  assert.equal(compile(r, watch, 123).until, 123);
  assert.deepEqual(compile(r, watch, 123).edits.map(e => e.skill), ["xhs.warmup", "xhs.reply_comments"]);
  assert.deepEqual(compile(r, intent("保持基础维护", [r], presets, [r.id])).edits.map(e => e.skill),
    ["xhs.morning_check", "xhs.warmup", "xhs.reply_comments"]);
  assert.equal(isRoutine("我的运营方案怎么样？"), false);
});
