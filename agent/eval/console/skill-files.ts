import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { parseDocument } from "yaml";
import { zipSync, strToU8 } from "fflate";
import platforms from "../../../src/loop/platforms.json";

export type Files = Record<string, string>;
const conversationGroups = ["general", "execution", "operations", "learning", "platforms"] as const;
const phoneGroups = platforms.map((p) => p.id);
export const groups = [...conversationGroups, ...phoneGroups];
export const main = "SKILL.md";
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const rev = (files: Files) =>
  hash(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
export const text = (s: string) => s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
export const idOf = (key: string) => {
  const [group, name] = key.split("/");
  return phoneGroups.includes(group) ? `${group}.${name}` : `conversation.${group}.${name}`;
};
export const folderName = (key: string, digest: string) =>
  "trial-" +
  Array.from(key.replace("/", "-").replace(/\d{8,}/g, "id"))
    .slice(0, 29)
    .join("") +
  "-" +
  digest.slice(0, 5) +
  "-" +
  digest.slice(5, 10);
const safe = (s: string) =>
  /^[\p{L}\p{N}_-][\p{L}\p{N} _.-]{0,99}$/u.test(s) &&
  !/[. ]$/.test(s) &&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s) &&
  !["__proto__", "prototype", "constructor", "node_modules"].includes(s);
export function validKey(k: string) {
  const [group, name, ...rest] = k.split("/");
  if (
    !groups.includes(group) ||
    rest.length ||
    !name ||
    !safe(name) ||
    !/^[\p{L}\p{N}_-]{1,64}$/u.test(name) ||
    name === "README"
  )
    throw Error("技能标识需要有效分类和 1–64 位字母、数字、下划线或短横线");
  return { group, name };
}
function skillBase(root: string, group: string) {
  return join(root, "skills", phoneGroups.includes(group) ? "phone" : "conversation", group);
}
export function portable(path: string) {
  return (
    path.length <= 196 &&
    path.split("/").every(safe) &&
    (/\.(md|txt)$/i.test(path) || /^(LICENSE|NOTICE|COPYING)$/i.test(path)) &&
    !/\/SKILL\.md$/i.test(path)
  );
}
export function checked(raw: Files) {
  const files: Files = {},
    seen = new Set<string>();
  let size = 0;
  for (const [path, value] of Object.entries(raw)) {
    const low = path.toLowerCase();
    if (!portable(path) || seen.has(low) || typeof value !== "string" || value.includes("\0"))
      throw Error("无效或重复的文档路径 " + path);
    if (value.length > 120000 || (size += value.length) > 650000 || seen.size >= 100)
      throw Error("文件过多或过大，单文件上限 12 万字符，每包最多 100 份、65 万字符");
    seen.add(low);
    files[path] = text(value);
  }
  if (!files[main]) throw Error("缺少 SKILL.md");
  return files;
}
const words = (x: unknown): string[] =>
  Array.isArray(x) ? x.flatMap(words) : typeof x === "string" ? x.split(/[,，\s]+/).filter(Boolean) : [];
export function info(files: Files, old: Files = {}) {
  const raw = files[main] ?? "",
    m = raw.match(/^\s*---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  const errors: string[] = [],
    warnings: string[] = [];
  let attributes: Record<string, unknown> = {};
  if (!m) errors.push("缺少完整的 YAML 元数据");
  else
    try {
      const doc = parseDocument(m[1]);
      if (doc.errors.length) throw Error();
      const vals = doc.toJS({ maxAliasCount: 0 });
      if (!vals || typeof vals !== "object" || Array.isArray(vals)) throw Error();
      attributes = vals;
    } catch {
      errors.push("YAML 格式不正确");
    }
  const read = (k: string) => (typeof attributes[k] === "string" ? String(attributes[k]).trim() : "");
  const name = read("name"),
    description = read("description"),
    body = m?.[2].trim() ?? "";
  if (/交代一件事|交给loop/i.test(name.replace(/\s/g, ""))) errors.push("该名称含 LOOP 保留词");
  if (description === "请核对网页内容并填写使用场景") errors.push("请将网页草稿的 description 改为实际使用场景");
  if (!name || !description || !body) errors.push("需要 name、description 和技能正文");
  const tools = words(attributes.tools ?? attributes["allowed-tools"]),
    requires = words(attributes.requires),
    runs = read("runs");
  const plugins = words(attributes.plugins ?? attributes.plugin);
  if (/motionharness/i.test(body)) plugins.push("MotionHarness");
  if (/codex/i.test(body) && !requires.includes("Codex")) warnings.push("正文提及 Codex，请核对电脑执行环境");
  const permissions = Object.keys(attributes).filter((k) =>
    /permission|access|network|sandbox|hook|mcp|command/i.test(k),
  );
  if (permissions.length) warnings.push("权限或运行配置需核对 · " + permissions.join("、"));
  if (tools.length) warnings.push("声明工具 · " + tools.join("、"));
  const priorHeader = old[main]?.match(/^\s*---\s*\n([\s\S]*?)\n---/m)?.[1];
  if (priorHeader && /^runs:/m.test(priorHeader) && priorHeader !== m?.[1])
    errors.push("关联手机流程的元数据已改变，请保留仓库原头部并单独审核流程变更");
  if (runs) warnings.push("关联手机流程 · " + runs);
  if (/(?:^|\s)(?:curl|powershell|bash|sudo|rm -|sh )|scripts\/|https?:\/\//im.test(raw))
    warnings.push("涉及命令、脚本或外部地址，请检查执行范围");
  for (const [path, v] of Object.entries(files)) {
    if (
      /^(<<<<<<<|=======|>>>>>>>|\|{7})|BEGIN .*PRIVATE KEY|Bearer\s+[\w.-]{16,}|(?:api[_-]?key|password|token)\s*[:=]\s*["']?[\w-]{14,}/im.test(
        v,
      )
    )
      errors.push(path + " 含冲突标记或疑似凭据");
  }
  for (const ref of raw.match(/references\/[\p{L}\p{N}_.\/-]+\.md/gu) ?? [])
    if (!files[ref]) errors.push("缺少 " + ref);
  for (const v of old[main]?.match(/\{\{[\w.-]+\}\}|\$\{[\w.-]+\}/g) ?? [])
    if (!raw.includes(v)) errors.push("缺少原有变量 " + v);
  return {
    name,
    description,
    version: String(attributes.version ?? "").slice(0, 80),
    tools,
    requires,
    plugins: [...new Set(plugins)],
    runs,
    permissions,
    license: read("license"),
    author: read("author"),
    errors: [...new Set(errors)],
    warnings,
    bodyRev: hash(body).slice(0, 10),
  };
}
export type Builtin = { key: string; flat: boolean; files: Files; excluded: string[]; revision: string };
function protect(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw Error("不允许符号链接 " + path.split(/[\\/]/).pop());
}
export function readBuiltin(root: string, key: string): Builtin {
  const { group, name } = validKey(key),
    base = skillBase(root, group),
    dir = join(base, name);
  for (const path of [join(root, "skills"), base, dir, dir + ".md"]) protect(path);
  const flat = existsSync(dir + ".md");
  if (flat && existsSync(dir)) throw Error("同名文件与技能目录冲突 " + key);
  const files: Files = {},
    excluded: string[] = [];
  if (flat) files[main] = text(readFileSync(dir + ".md", "utf8"));
  else if (existsSync(dir)) {
    function walk(folder: string, prefix = "") {
      for (const e of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, e.name),
          rel = prefix + e.name;
        if (e.isSymbolicLink()) throw Error("技能含符号链接 " + key);
        if (e.isDirectory() && safe(e.name)) walk(path, rel + "/");
        else if (e.isFile() && portable(rel)) files[rel] = text(readFileSync(path, "utf8"));
        else excluded.push(rel);
      }
    }
    walk(dir);
  }
  return { key, flat, files, excluded, revision: rev(files) };
}
export function readAttachment(root: string, key: string, file: string) {
  const skill = readBuiltin(root, key);
  if (
    !skill.excluded.includes(file) ||
    !file.split("/").every(safe) ||
    !/\.(?:yaml|yml|json|ts|html)$/i.test(file)
  )
    throw Error("仅可预览技能目录内的文本附件");
  const { group, name } = validKey(key);
  const dest = join(skillBase(root, group), name, file);
  protect(dest);
  const st = lstatSync(dest);
  if (!st.isFile() || st.size > 500000) throw Error("附件过大，仅支持 500 KB 以内的文本");
  const body = readFileSync(dest, "utf8");
  if (body.includes("\0")) throw Error("仅可预览文本附件");
  return body;
}
export function scan(root: string) {
  const out = new Map<string, Builtin>();
  protect(join(root, "skills"));
  for (const g of groups) {
    const dir = skillBase(root, g);
    protect(dir);
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || e.name === "README.md") continue;
      if (e.isDirectory() ? !existsSync(join(dir, e.name, main)) : !e.name.endsWith(".md")) continue;
      const key = g + "/" + (e.isDirectory() ? e.name : e.name.slice(0, -3));
      out.set(key, readBuiltin(root, key));
    }
  }
  return out;
}
export function trial(key: string, files: Files) {
  const folder = folderName(key, rev(files));
  const entries = Object.fromEntries(Object.entries(files).map(([p, v]) => [folder + "/" + p, strToU8(v)]));
  return { folder, data: Buffer.from(zipSync(entries)).toString("base64") };
}
export function merge(base: Files, local: Files, latest: Files) {
  const files: Files = {},
    conflicts: string[] = [];
  for (const k of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(latest)])) {
    const a = base[k],
      b = local[k],
      c = latest[k];
    let v = b;
    if (a === b) v = c;
    else if (c !== a && b !== c) {
      if (a == null || b == null || c == null) {
        conflicts.push(k);
      } else {
        const dir = mkdtempSync(join(tmpdir(), "loop-compare-"));
        try {
          for (const [p, x] of [
            ["local", b],
            ["base", a],
            ["upstream", c],
          ])
            writeFileSync(join(dir, p), x);
          const r = Bun.spawnSync(["git", "merge-file", "--diff3", "-p", "local", "base", "upstream"], {
            cwd: dir,
            windowsHide: true,
          });
          if (r.exitCode !== 0) conflicts.push(k);
          if (r.exitCode < 128 && r.stdout.length) v = text(r.stdout.toString());
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
    if (v !== undefined) files[k] = v;
  }
  return { files, conflicts };
}

// A repository release touches only the files explicitly reviewed. Never replace a whole folder.
export function writeRelease(root: string, old: Builtin, files: Files) {
  const { group, name } = validKey(old.key);
  if (old.flat && Object.keys(files).some((p) => p !== main))
    throw Error("单文件技能无法容纳附件，请先转换成目录技能");
  const paths = [...new Set([...Object.keys(files), ...Object.keys(old.files)])].filter(
    (p) => files[p] !== old.files[p],
  );
  if (!paths.length) throw Error("内容没有变化");
  const target = (p: string) =>
    join("skills", phoneGroups.includes(group) ? "phone" : "conversation", group, old.flat ? name + ".md" : join(name, p)).replaceAll("\\", "/");
  const relative = paths.map(target);
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
    });
    if (r.exitCode) throw Error("Git 操作未完成 · " + r.stderr.toString().slice(0, 400));
    return r.stdout.toString().trim();
  };
  if (
    git(["rev-parse", "--show-prefix"]) ||
    git(["status", "--porcelain", "--untracked-files=all", "--", ...relative])
  )
    throw Error("目标文件有未提交改动，请先核对 Git 状态");
  if (readBuiltin(root, old.key).revision !== old.revision) throw Error("仓库已变化，请刷新后重试");
  const originals = new Map<string, Buffer | undefined>();
  const replace = (path: string, data: Buffer | string | undefined) => {
    if (data === undefined) {
      if (existsSync(path)) unlinkSync(path);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + ".loop-" + crypto.randomUUID();
    writeFileSync(tmp, data, { flag: "wx" });
    try {
      renameSync(tmp, path);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  };
  const created: string[] = [];
  let staged = false;
  try {
    for (const p of paths) {
      if (!portable(p)) throw Error("非法文件名");
      const dest = join(root, target(p));
      for (let q = dest; q !== root; q = dirname(q)) {
        protect(q);
        if (dirname(q) === q) throw Error("无效仓库路径");
      }
      if (!Object.hasOwn(old.files, p) && existsSync(dest)) throw Error("已有同名文件");
      originals.set(dest, existsSync(dest) ? readFileSync(dest) : undefined);
      if (!existsSync(dest)) created.push(target(p));
      replace(dest, files[p]);
    }
    if (created.length) {
      git(["add", "--intent-to-add", "--", ...created]);
      staged = true;
    }
    git(["commit", "--only", "-m", "skills: " + old.key + " " + rev(files).slice(0, 12), "--", ...relative]);
  } catch (e) {
    if (staged)
      try {
        git(["reset", "-q", "HEAD", "--", ...created]);
      } catch {
        /* restore files even if the index is locked */
      }
    for (const [path, bytes] of originals) replace(path, bytes);
    throw e;
  }
  return git(["rev-parse", "HEAD"]);
}
