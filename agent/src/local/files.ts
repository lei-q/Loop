/**
 * files_*: the model reads files in the workspace and in skills' folders, and writes only in the
 * workspace (`~/.loop/workspace`). Paths are judged on their real location (paths.ts).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import type { LocalTool } from "./types";
import { ensureWorkspace, resolveIn, type Roots, workspaceDir } from "./paths";

const READ_MAX_BYTES = 2_000_000;
const WRITE_MAX_BYTES = 2_000_000;
const TEXT_MAX_CHARS = 30_000;
const LIST_MAX = 200;
const GREP_MAX = 100;
const GREP_FILE_MAX = 1_000_000;
const SKIP = new Set([".git", "node_modules", ".DS_Store"]);

const isText = (b: Buffer) => !b.subarray(0, 8000).includes(0);

/** Every file under `dir` (relative paths), links not followed, at most `max`. */
function walk(dir: string, max: number): string[] {
  const out: string[] = [];
  const go = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= max) return;
      if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) go(p);
      else if (e.isFile()) out.push(relative(dir, p));
    }
  };
  go(dir);
  return out;
}

export function filesTools(roots: Roots): LocalTool[] {
  const readPath = (p: string) => resolveIn(roots.read(), p);
  const writePath = (p: string) => resolveIn([workspaceDir()], p);
  const dirOf = (p: string | undefined) => (p?.trim() ? readPath(p) : workspaceDir());

  return [
    {
      name: "files_read",
      level: "read",
      description: "读一个文本文件（工作区 ~/.loop/workspace、技能目录里的）。大文件用 offset/limit（行号，从 1 开始）分段读。相对路径从工作区算起；技能目录里的文件写绝对路径（读技能时返回的 dir 加上 files 里的相对路径）。",
      schema: z.object({
        path: z.string(),
        offset: z.number().int().min(1).optional().describe("从第几行开始"),
        limit: z.number().int().min(1).max(2000).optional().describe("最多读几行，默认 400"),
      }),
      execute: async ({ path, offset, limit }: { path: string; offset?: number; limit?: number }) => {
        const file = readPath(path);
        const st = statSync(file);
        if (!st.isFile()) throw new Error(`${path} 不是文件（看目录用 files_list）`);
        if (st.size > READ_MAX_BYTES) throw new Error(`文件太大（${Math.round(st.size / 1000)} KB，上限 ${READ_MAX_BYTES / 1000} KB）：用 files_grep 找要的部分`);
        const buf = readFileSync(file);
        if (!isText(buf)) throw new Error(`${path} 不是文本文件，读不了`);
        const lines = buf.toString("utf8").split("\n");
        const from = offset ?? 1;
        let text = lines.slice(from - 1, from - 1 + (limit ?? 400)).join("\n");
        const cut = text.length > TEXT_MAX_CHARS;
        if (cut) text = text.slice(0, TEXT_MAX_CHARS);
        const shown = text.split("\n").length;
        return { path: file, totalLines: lines.length, from, to: from + shown - 1, text, ...(cut || from - 1 + shown < lines.length ? { more: `没读完，接着用 offset=${from + shown}` } : {}) };
      },
    },
    {
      name: "files_list",
      level: "read",
      description: "列出一个目录里的文件和子目录（默认工作区）。",
      schema: z.object({ path: z.string().optional() }),
      execute: async ({ path }: { path?: string }) => {
        const dir = dirOf(path);
        if (!statSync(dir).isDirectory()) throw new Error(`${path} 不是目录`);
        const all = readdirSync(dir, { withFileTypes: true }).filter((e) => !SKIP.has(e.name));
        const entries = all.slice(0, LIST_MAX).map((e) => {
          const p = join(dir, e.name);
          return e.isDirectory() ? { name: `${e.name}/` } : { name: e.name, bytes: e.isFile() ? statSync(p).size : undefined };
        });
        return { path: dir, entries, ...(all.length > LIST_MAX ? { more: `还有 ${all.length - LIST_MAX} 项没列` } : {}) };
      },
    },
    {
      name: "files_glob",
      level: "read",
      description: "按通配符找文件，例如 `**/*.md`（默认在工作区里找）。",
      schema: z.object({ pattern: z.string(), path: z.string().optional() }),
      execute: async ({ pattern, path }: { pattern: string; path?: string }) => {
        const dir = dirOf(path);
        const files: string[] = [];
        for await (const f of new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: true })) {
          if (f.split("/").some((s) => SKIP.has(s))) continue;
          files.push(f);
          if (files.length >= LIST_MAX) break;
        }
        files.sort();
        return { path: dir, files, ...(files.length >= LIST_MAX ? { more: "结果太多，只列了前面的；换个更具体的通配符" } : {}) };
      },
    },
    {
      name: "files_grep",
      level: "read",
      description: "在目录里按正则搜文件内容（默认在工作区里搜），返回 文件:行号:内容。glob 可限定文件，如 `**/*.md`。",
      schema: z.object({
        pattern: z.string().describe("正则"),
        path: z.string().optional(),
        glob: z.string().optional(),
        ignoreCase: z.boolean().optional(),
      }),
      execute: async ({ pattern, path, glob, ignoreCase }: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean }) => {
        let re: RegExp;
        try {
          re = new RegExp(pattern, ignoreCase ? "i" : "");
        } catch (e) {
          throw new Error(`正则写得不对：${(e as Error).message}`);
        }
        const dir = dirOf(path);
        const g = glob ? new Bun.Glob(glob) : null;
        const hits: string[] = [];
        for (const rel of walk(dir, 5000)) {
          if (g && !g.match(rel)) continue;
          const file = join(dir, rel);
          let buf: Buffer;
          try {
            if (statSync(file).size > GREP_FILE_MAX) continue;
            buf = readFileSync(file);
          } catch {
            continue;
          }
          if (!isText(buf)) continue;
          const lines = buf.toString("utf8").split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (!re.test(lines[i])) continue;
            hits.push(`${rel}:${i + 1}:${lines[i].slice(0, 300)}`);
            if (hits.length >= GREP_MAX) return { path: dir, hits, more: "命中太多，只列了前面的；把正则写得更具体" };
          }
        }
        return { path: dir, hits };
      },
    },
    {
      name: "files_write",
      level: "write",
      description: "写一个文本文件（整个覆盖，目录不存在会建）。只能写在工作区 ~/.loop/workspace 里，单个文件不超过 2 MB。改已有文件的一小段用 files_edit。",
      schema: z.object({ path: z.string().describe("相对工作区的路径，或工作区里的绝对路径"), content: z.string() }),
      execute: async ({ path, content }: { path: string; content: string }) => {
        ensureWorkspace();
        const file = writePath(path);
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > WRITE_MAX_BYTES) throw new Error(`内容太大（${Math.round(bytes / 1000)} KB，上限 ${WRITE_MAX_BYTES / 1000} KB）`);
        if (existsSync(file) && statSync(file).isDirectory()) throw new Error(`${path} 是目录`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
        return { ok: true, path: file, bytes };
      },
    },
    {
      name: "files_edit",
      level: "write",
      description: "改工作区里一个文本文件的一小段：把 old 换成 new。old 必须在文件里正好出现一次（不然给更长的上下文，或设 replaceAll）。",
      schema: z.object({ path: z.string(), old: z.string().min(1), new: z.string(), replaceAll: z.boolean().optional() }),
      execute: async ({ path, old, new: next, replaceAll }: { path: string; old: string; new: string; replaceAll?: boolean }) => {
        const file = writePath(path);
        if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${path} 不存在（新建用 files_write）`);
        const text = readFileSync(file, "utf8");
        const n = text.split(old).length - 1;
        if (n === 0) throw new Error("文件里没有找到 old 这段文字（要和原文一字不差，包括空格和换行）");
        if (n > 1 && !replaceAll) throw new Error(`old 在文件里出现了 ${n} 次：写长一点让它只匹配一处，或者设 replaceAll`);
        const out = replaceAll ? text.split(old).join(next) : text.replace(old, () => next);
        if (Buffer.byteLength(out, "utf8") > WRITE_MAX_BYTES) throw new Error(`改完文件会超过 ${WRITE_MAX_BYTES / 1000} KB`);
        writeFileSync(file, out);
        return { ok: true, path: file, replaced: replaceAll ? n : 1 };
      },
    },
  ];
}
