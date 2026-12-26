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
  mkdirSync(join(root, "skills/ai"), { recursive: true });
  writeFileSync(join(root, "skills/ai/base.md"), raw);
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
  const page = await fetchSource(
    source,
    async () => "<html><pre>" + raw + "</pre><script>ignore me</script></html>",
  );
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
    k = "ai/base";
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
  const p = await go("preview", { prompt: "测试", approved: true });
  expect(p.analysis).toContain("保留");
  const d = await go("add", { ticket: p.ticket });
  expect(scan(root).size).toBe(1);
  await expect(go("verify", verify)).rejects.toThrow("导出");
  const v = await go("trial");
  const files = unzipSync(Buffer.from(v.data, "base64"));
  expect(new TextDecoder().decode(files[v.folder + "/" + main])).toBe(raw);
  db.query("insert into spans values(?,?,?,?,?)").run(
    "mac",
    "run",
    123,
    JSON.stringify({ rev: d.meta.bodyRev }),
    "user:" + v.folder,
  );
  expect(lib.detail(key).matches.length).toBe(1);
  await go("verify", verify);
  await go("save", { files: pack(raw + "edit") });
  await expect(go("publish", { approved: true })).rejects.toThrow("验证");
  expect(lib.detail(key).matches.length).toBe(0);
  await expect(go("save", { token: d.token, files: pack() })).rejects.toThrow("变化");
  await go("trial");
  await go("verify", verify);
  writeFileSync(join(root, "other.txt"), "x");
  git("add", "other.txt");
  const r = await go("publish", { approved: true });
  expect(git("diff", "--cached", "--name-only")).toBe("other.txt");
  expect(git("show", "--format=", "--name-only", "HEAD")).toBe("skills/general/example/SKILL.md");
  expect(r.b.revision).toBe(rev(pack(raw + "edit")));
  const path = join(root, "skills", key, main);
  await go("rollback", { sha: r.history[0].sha });
  expect(existsSync(path)).toBe(true);
  await go("verify", verify);
  await go("publish", { approved: true });
  expect(existsSync(path)).toBe(false);
}, 30000);
test("dirty target files survive publish and discarded candidate is not installed", async () => {
  const { root, go } = fixture(),
    k = "ai/base",
    path = join(root, "skills/ai/base.md");
  writeFileSync(path, raw + "manual");
  await go("save", { files: pack(raw + "candidate") }, k);
  await go("trial", {}, k);
  await go("verify", verify, k);
  await expect(go("publish", { approved: true }, k)).rejects.toThrow("未提交");
  expect(readFileSync(path, "utf8")).toBe(raw + "manual");
  await go("discard", {}, k);
  const { ticket } = await go("preview", { files: pack() });
  await go("add", { ticket });
  await go("discard");
  expect(scan(root).size).toBe(1);
}, 30000);
