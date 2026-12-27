import { expect, test, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { unzipSync } from "fflate";
import { Database } from "bun:sqlite";
import { SkillLibrary } from "./skill-library";
import { snapshot, fetchSource, download } from "./skill-source";
import { checked, info, main, merge, scan, rev } from "./skill-files";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
const raw = "---\nname: 示例\ndescription: 测试用\n---\n\n第 1 行\n第 2 行\n第 3 行\n第 4 行\n第 5 行\n";
const source = { url: "https://example.org/skill.md" };
const key = "general/example";
const pack = (body = raw) => ({ [main]: body });
const verify = { approved: true, reviewer: "审核", test: "触发正确", regression: "无误触发" };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "loop-skills-test-"));
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: root, windowsHide: true });
    if (p.exitCode) throw Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.org");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(root, "skills/conversation/general/example"), { recursive: true });
  writeFileSync(join(root, "skills/conversation/general/example/SKILL.md"), raw);
  git("add", ".");
  git("commit", "-qm", "initial");
  const remote = { snap: snapshot(pack(), source, "v1"), fail: false, calls: 0 };
  const db = new Database(":memory:");
  db.exec("create table spans(device,run,at,body,skill);create table trace_marks(device,run,body)");
  const lib = new SkillLibrary(
    root,
    root,
    db,
    async () => {
      remote.calls++;
      if (remote.fail) throw Error("offline");
      return remote.snap;
    },
    async () => JSON.stringify({ analysis: "建议保留", body: raw }),
  );
  cleanup.push(() => {
    lib.db.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const go = (op: string, custom: object = {}, k = key) => {
    const { token, b } = lib.detail(k);
    return lib.act({ op, key: k, current: b.revision, token, ...custom });
  };
  return { root, git, lib, remote, db, go };
}
test("GitHub repository choice, code exclusion, web page and public URL restrictions", async () => {
  const read = async (url: string) => {
    if (url.includes("/commits/"))
      return JSON.stringify({ sha: "a".repeat(40), commit: { tree: { sha: "c".repeat(40) } } });
    if (url.includes("/git/trees/"))
      return JSON.stringify({
        tree: ["a/SKILL.md", "b/SKILL.md", "b/install.sh", "LICENSE"].map((path) => ({
          type: "blob",
          path,
          mode: "100644",
          sha: "1".repeat(40),
        })),
      });
    if (url.endsWith("LICENSE")) return "MIT";
    if (!url.endsWith("b/SKILL.md")) throw Error("unexpected access");
    return raw;
  };
  const url = "https://github.com/team/examples";
  expect(await fetchSource({ url }, read)).toEqual({ choices: ["a/SKILL.md", "b/SKILL.md"] });
  const p = await fetchSource({ url, path: "b/SKILL.md" }, read);
  const historical = await fetchSource(
    { url, path: "b/SKILL.md" },
    async (u) => {
      if (u.includes("/commits/")) expect(u.endsWith("a".repeat(40))).toBe(true);
      return read(u);
    },
    "a".repeat(40),
  );
  expect(historical).toMatchObject({ source: { url, path: "b/SKILL.md" }, sha: "a".repeat(40) });
  expect(p).toMatchObject({
    license: "MIT",
    author: "team",
    files: pack(),
    excluded: ["install.sh · 1111111111"],
  });
  const page = await fetchSource(source, async () => "<html><pre>" + raw + "</pre><script>ignore me</script></html>");
  expect(page).toMatchObject({ files: pack(raw.trim()) });
  for (const s of [
    "http://localhost/",
    "https://127.0.0.1/",
    "https://user@example.org/",
    "https://[::1]/",
    "https://example.org/?token=123",
  ])
    await expect(download(s)).rejects.toThrow();
}, 30000);
test("partial edits preserve LOOP changes and force conflict decisions", () => {
  const original = pack(),
    local = pack(raw.replace("1", "一")),
    upstream = pack(raw.replace("5", "五"));
  expect(merge(original, local, upstream)).toEqual({ files: pack(local[main].replace("5", "五")), conflicts: [] });
  const conflict = merge(original, local, pack(raw.replace("1", "另")));
  expect(conflict.conflicts).toEqual([main]);
  expect(info(conflict.files).errors.length).toBeGreaterThan(0);
  expect(merge({ ...original, "a.md": "old" }, { ...local, "a.md": "new" }, upstream).conflicts).toContain("a.md");
  expect(info(pack(raw + "references/missing.md")).errors).toHaveLength(1);
  for (const path of ["../file.md", "a\\b.md", "COM1.md", "install.sh", "a/SKILL.md", ".git/unsafe.md"])
    expect(() => checked({ ...original, [path]: "x" })).toThrow();
}, 30000);
test("link and daily refresh preserve baseline, ignore exact digest, errors and deduplicated notices", async () => {
  const { lib, remote, go } = fixture(),
    k = "general/example";
  await lib.due();
  expect(remote.calls).toBe(0);
  const { ticket } = await go("preview", source);
  await go("link", { ticket }, k);
  await lib.due();
  expect(remote.calls).toBe(1);
  remote.snap = snapshot(pack(), source, "unrelated");
  await lib.due(true);
  expect(lib.notices()).toEqual([]);
  remote.snap = snapshot(pack(raw + "modified"), source, "v2");
  await lib.due(true);
  expect(lib.notices()).toHaveLength(1);
  expect(lib.notices()).toEqual([]);
  expect((await go("ignore", {}, k)).row.pending).toBe(false);
  remote.snap = snapshot(pack(raw + "newer"), source, "v3");
  await lib.due(true);
  const d = await go("merge", {}, k);
  expect(d.b.files).toEqual(pack());
  expect(d.base.sha).toBe("v1");
  expect(d.draft.target.sha).toBe("v3");
  remote.fail = true;
  await lib.due(true);
  expect(lib.detail(k).error).toBe("offline");
  expect(lib.notices()).toHaveLength(1);
  remote.fail = false;
  remote.snap = snapshot(pack(raw + "more"), source, "v4");
  await lib.due(true);
  expect(lib.detail(k).draft?.target?.sha).toBe("v3");
  await go("trial", {}, k);
  await go("verify", verify, k);
  const published = await go("publish", { approved: true }, k);
  expect(published.base.sha).toBe("v3");
  expect(published.row.pending).toBe(true);
  expect(published.b.files).toEqual(pack(raw + "newer"));
}, 30000);
test("candidate, trial, telemetry, proof, scoped Git commit, reviewed rollback", async () => {
  const { root, git, lib, db, go } = fixture();
  const candidate = "general/new-example";
  const p = await go("preview", { prompt: "测试", approved: true });
  expect(p.analysis).toContain("保留");
  const d = await go("add", { ticket: p.ticket }, candidate);
  expect(scan(root).size).toBe(1);
  await expect(go("verify", verify, candidate)).rejects.toThrow("导出");
  const v = await go("trial", {}, candidate);
  const files = unzipSync(Buffer.from(v.data, "base64"));
  expect(new TextDecoder().decode(files[v.folder + "/" + main])).toBe(raw);
  db.query("insert into spans values(?,?,?,?,?)").run(
    "mac",
    "run",
    123,
    JSON.stringify({ rev: d.meta.bodyRev }),
    "user:" + v.folder,
  );
  expect(lib.detail(candidate).matches.length).toBe(1);
  await go("verify", verify, candidate);
  await go("save", { files: pack(raw + "edit") }, candidate);
  await expect(go("publish", { approved: true }, candidate)).rejects.toThrow("验证");
  expect(lib.detail(candidate).matches.length).toBe(0);
  await expect(go("save", { token: d.token, files: pack() }, candidate)).rejects.toThrow("变化");
  await go("trial", {}, candidate);
  await go("verify", verify, candidate);
  writeFileSync(join(root, "other.txt"), "x");
  git("add", "other.txt");
  const r = await go("publish", { approved: true }, candidate);
  expect(git("diff", "--cached", "--name-only")).toBe("other.txt");
  expect(git("show", "--format=", "--name-only", "HEAD")).toBe("skills/conversation/general/new-example/SKILL.md");
  expect(r.b.revision).toBe(rev(pack(raw + "edit")));
  const path = join(root, "skills", "conversation", "general", "new-example", main);
  await go("rollback", { sha: r.history[0].sha }, candidate);
  expect(existsSync(path)).toBe(true);
  await go("verify", verify, candidate);
  await go("publish", { approved: true }, candidate);
  expect(existsSync(path)).toBe(false);
}, 30000);
test("dirty target files survive publish and discarded candidate is not installed", async () => {
  const { root, go } = fixture(),
    k = "general/example",
    path = join(root, "skills/conversation/general/example/SKILL.md");
  writeFileSync(path, raw + "manual");
  await go("save", { files: pack(raw + "candidate") }, k);
  await go("trial", {}, k);
  await go("verify", verify, k);
  await expect(go("publish", { approved: true }, k)).rejects.toThrow("未提交");
  expect(readFileSync(path, "utf8")).toBe(raw + "manual");
  await go("discard", {}, k);
  const { ticket } = await go("preview", { files: pack() });
  await go("add", { ticket }, "general/new-example");
  await go("discard", {}, "general/new-example");
  expect(scan(root).size).toBe(1);
}, 30000);

test("示例工作区只读仓库，不能读取本地草稿；讨论须确认且限定已保存文件", async () => {
  const { root, lib, go } = fixture();
  const dir = join(root, "skills", "conversation", "general", "example");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, main), raw);
  writeFileSync(join(dir, "ref.md"), "original");
  writeFileSync(join(dir, "view.html"), "<html>preview</html>");
  await go("save", { files: { ...pack(), "ref.md": "private draft" } });
  expect(JSON.stringify(lib.browse({ op: "read", key }))).not.toContain("private draft");
  expect(lib.browse({ op: "attachment", key, path: "view.html" })).toEqual({ body: "<html>preview</html>" });
  expect(() => lib.browse({ op: "attachment", key, path: "../view.html" })).toThrow();
  expect(() => lib.browse({ op: "save", key })).toThrow();
  await expect(go("suggest", { path: "ref.md", prompt: "检查" })).rejects.toThrow("确认");
  await expect(go("suggest", { approved: true, path: "../ref.md" })).rejects.toThrow("已保存");
  await expect(
    go("suggest", { approved: true, path: "ref.md", conversation: "token=abcdefghijklmnop" }),
  ).rejects.toThrow("凭据");
  const r = await go("suggest", { approved: true, path: "ref.md", prompt: "检查" });
  expect(r.analysis).toBe("建议保留");
  expect(lib.detail(key).draft?.files["ref.md"]).toBe("private draft");
}, 30000);

test("停用与归档保护客户端设置，旧开关不能覆盖外部修改", async () => {
  const { root, go, lib } = fixture(),
    key = "general/example",
    path = join(root, "settings.json");
  writeFileSync(path, JSON.stringify({ other: { keep: true }, skills: { disabled: ["xhs.other"], extra: 1 } }));
  await go("disable", { approved: true, expected: true }, key);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    other: { keep: true },
    skills: { disabled: ["xhs.other", "conversation.general.example"], extra: 1 },
  });
  await expect(go("archive", { approved: true, expected: true }, key)).rejects.toThrow("开关已变化");
  expect(lib.detail(key).archive).toBeUndefined();
  await go("archive", { approved: true, expected: false }, key);
  await expect(go("save", { files: pack() }, key)).rejects.toThrow("恢复归档");
  expect(lib.browse({ op: "list" }).rows![0].disabled).toBeUndefined();
  expect(lib.browse({ op: "list" }).rows![0].archived).toBeFalse();
  await go("restore", { approved: true, expected: false }, key);
  expect(lib.detail(key).row.disabled).toBeTrue();
  await go("enable", { approved: true, expected: false }, key);
  expect(lib.detail(key).row.disabled).toBeFalse();
});
test("删除在提交前复查代码、文档、排程、运行和候选，回滚保留单文件路径", async () => {
  const { root, go, lib } = fixture(),
    key = "general/example",
    opts = { approved: true, confirmation: "conversation.general.example" };
  await expect(go("remove", { ...opts, confirmation: "wrong" }, key)).rejects.toThrow("核对");
  await go("remove", opts, key);
  await go("verify", verify, key);
  mkdirSync(join(root, "agent/src"), { recursive: true });
  writeFileSync(join(root, "agent/src/link.ts"), 'use_skill("conversation.general.example")');
  writeFileSync(join(root, "skills/conversation/general/foo.md"), raw + "引用 skills/conversation/general/example/SKILL.md");
  const src = await lib.act({ op: "preview", files: pack(raw + "引用 conversation.general.example") });
  await lib.act({ op: "add", key: "general/other", ticket: src.ticket });
  const db = new Database(join(root, "loop.db"));
  db.exec(
    "CREATE TABLE job(skill_id,enabled);CREATE TABLE run(skill_id,status);INSERT INTO job VALUES('conversation.general.example',1),('conversation.general.example',0);INSERT INTO run VALUES('conversation.general.example','done'),('conversation.general.example','yielded')",
  );
  expect(await go("impact", {}, key)).toMatchObject({ jobs: 1, paused: 1, running: 1 });
  expect((await go("impact", {}, key)).refs.sort()).toEqual(
    ["agent/src/link.ts", "general/foo/SKILL.md", "候选 general/other"].sort(),
  );
  await expect(go("publish", { approved: true }, key)).rejects.toThrow("排程");
  expect(readFileSync(join(root, "skills/conversation/general/example/SKILL.md"), "utf8")).toBe(raw);
  db.exec("delete from job;delete from run");
  db.close();
  writeFileSync(join(root, "agent/src/link.ts"), "");
  writeFileSync(join(root, "skills/conversation/general/foo.md"), raw);
  await go("discard", {}, "general/other");
  const del = await go("publish", { approved: true }, key);
  expect(del.row.deleted).toBeTrue();
  await go("rollback", { sha: del.history[0].sha }, key);
  await go("trial", {}, key);
  await go("verify", verify, key);
  await go("publish", { approved: true }, key);
  expect(readFileSync(join(root, "skills/conversation/general/example/SKILL.md"), "utf8")).toBe(raw);
});
test("录入区分平台知识、手机流程和跨平台方法，合并保留元数据并拒绝过期目标", async () => {
  const { lib, go } = fixture();
  for (const [text, group] of [
    ["小红书平台规则", "platforms"],
    ["小红书手机操作", "xhs"],
    ["增长分析", "operations"],
    ["浏览器操作", "execution"],
    ["复盘", "learning"],
    ["会议摘要", "general"],
  ]) {
    const p = await lib.act({ op: "preview", files: pack(raw.replace("测试用", text)) });
    expect(p.recommendation.group).toBe(group);
  }
  const same = await lib.act({ op: "preview", files: pack() });
  expect(same.recommendation.matches[0].why).toBe("文档完全相同");
  const p = await lib.act({
    op: "preview",
    files: pack(raw.replace("第 1 行", "新材料").replace("测试用", "更新内容")),
  });
  const { token, current, key } = p.recommendation.matches[0];
  await go("disable", { expected: true, approved: true }, key);
  await expect(lib.act({ op: "integrate", token, current, key, ticket: p.ticket, approved: true })).rejects.toThrow(
    "版本已变化",
  );
  const merged = await go("integrate", { ticket: p.ticket, approved: true }, key);
  expect(merged.draft.files[main]).toContain("新材料");
  expect(merged.draft.files[main]).toStartWith(raw);
  expect(merged.draft.files[main]).not.toContain("更新内容");
});
