import { Database } from "bun:sqlite";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  lstatSync,
  renameSync,
  unlinkSync,
  mkdirSync,
} from "node:fs";
import { resolve, dirname, join } from "node:path";
import { homedir } from "node:os";
import { idOf, main, scan, type Builtin } from "./skill-files";
import { location } from "./desktop-location";
import platforms from "../../../src/loop/platforms.json";

export function lifecyclePaths(root: string) {
  if (resolve(root) !== resolve(import.meta.dir, "../../.."))
    return { settings: join(root, "settings.json"), db: join(root, "loop.db") };
  return {
    settings: resolve(
      process.env.LOOP_SETTINGS ||
        join(process.env.HOME || process.env.USERPROFILE || homedir(), ".loop", "settings.json"),
    ),
    db: location(),
  };
}
function settings(path: string) {
  const raw = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  let data;
  try {
    data = raw === undefined ? {} : JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw Error("设置格式有误，请在客户端核对");
  }
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    (data.skills !== undefined && (!data.skills || typeof data.skills !== "object" || Array.isArray(data.skills)))
  )
    throw Error("设置格式有误");
  const ids = data.skills?.disabled ?? [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw Error("技能开关格式有误");
  return { data, raw, off: new Set<string>(ids) };
}
export function switches(path: string) {
  try {
    return settings(path).off;
  } catch {
    return undefined;
  }
}
export function switchSkill(path: string, id: string, enabled: boolean, expected: boolean) {
  const { data, raw, off } = settings(path);
  if (off.has(id) === expected) throw Error("客户端开关已变化，请刷新");
  if (enabled === expected) return;
  if (existsSync(path) && !lstatSync(path).isFile()) throw Error("设置路径无效");
  if (enabled) off.delete(id);
  else off.add(id);
  data.skills = { ...data.skills, disabled: [...off] };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + crypto.randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    if (settings(path).raw !== raw) throw Error("并发修改");
    renameSync(tmp, path);
  } catch {
    throw Error("设置已变化或无法写入，请刷新后重试");
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
export type Impact = {
  refs: string[];
  jobs: number;
  paused: number;
  running: number;
  database: string;
  blockers: string[];
  files: string[];
  other: string[];
};
export function impact(
  root: string,
  dbPath: string,
  b: Builtin,
  drafts: { key: string; draft?: { files: Record<string, string> } }[],
): Impact {
  const id = idOf(b.key);
  const refs = new Set<string>(),
    blockers: string[] = [];
  // Keys are validated by validKey, so the generated dot in the id is the only regexp metacharacter.
  const mentions = new RegExp(
    "(^|[^a-zA-Z0-9_.-])(?:" + id.replaceAll(".", "\\.") + "|" + b.key + ")(?=$|\\.md\\b|[^a-zA-Z0-9_.-])",
    "i",
  );
  for (const [key, other] of scan(root)) {
    if (key === b.key) continue;
    for (const [name, text] of Object.entries(other.files)) if (mentions.test(text)) refs.add(key + "/" + name);
  }
  for (const row of drafts)
    if (row.key !== b.key && row.draft && Object.values(row.draft.files).some((text) => mentions.test(text)))
      refs.add("候选 " + row.key);
  function walk(dir: string) {
    const path = join(root, dir);
    if (!existsSync(path) || !lstatSync(path).isDirectory()) return;
    for (const e of readdirSync(path, { withFileTypes: true })) {
      const file = dir + "/" + e.name;
      if (
        e.name.startsWith(".") ||
        e.isSymbolicLink() ||
        ["tests", "test", "node_modules", "dist", "target"].includes(e.name)
      )
        continue;
      if (e.isDirectory()) walk(file);
      else if (
        e.isFile() &&
        /\.(rs|ts|tsx|md|json|ya?ml)$/.test(e.name) &&
        !/\.(test|spec)\.|^tests\.rs$/.test(e.name)
      ) {
        const text = readFileSync(join(root, file), "utf8").replace(/\\+/g, "/");
        const code = /\.(rs|ts|tsx)$/.test(e.name);
        if (
          mentions.test(text) &&
          (!code ||
            id.includes(".") ||
            text.toLowerCase().includes(b.key.toLowerCase()) ||
            ["'", String.fromCharCode(34), String.fromCharCode(96)].some((q) => text.includes(q + id + q)))
        )
          refs.add(file);
      }
    }
  }
  for (const dir of [
    "skills/playbooks",
    "agent/prompts",
    "agent/operations",
    "agent/planner",
    "agent/skills",
    "agent/phone",
    "agent/src",
    "agent/publishing",
    "agent/computer",
    "shared",
    "src/loop",
    "crates/loop-core/src",
    "src-tauri/src",
    "engine/src",
  ])
    walk(dir);
  if (refs.size) blockers.push("先处理 " + refs.size + " 处技能或代码引用");
  if (b.excluded.length) blockers.push("包含脚本或非受管附件，请在仓库中审核完整目录");
  const phone = platforms.some((p) => b.key.startsWith(p.id + "/")) || /^runs:/m.test(b.files[main] || "");
  let jobs = 0,
    paused = 0,
    running = 0,
    database = "未找到本机数据库";
  if (existsSync(dbPath)) {
    let db: Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true });
      const counts = db
        .query<
          { jobs: number; paused: number; running: number },
          [string]
        >("select (select count(*) from job where skill_id=?1 and enabled!=0) jobs, (select count(*) from job where skill_id=?1 and enabled=0) paused, (select count(*) from run where skill_id=?1 and status not in ('done','failed','cancelled')) running")
        .get(id)!;
      ({ jobs, paused, running } = counts);
      database = "已核对本机排程与运行";
    } catch {
      database = "数据库不可用，无法核对任务";
      blockers.push(database);
    } finally {
      db?.close();
    }
  }
  if (jobs || paused || running) blockers.push("仍有排程或未完成任务，先处理依赖再删除");
  if (phone) blockers.push("手机操作与宿主执行器绑定，需先在代码中解除绑定");
  return { refs: [...refs], jobs, paused, running, database, blockers, files: Object.keys(b.files), other: b.excluded };
}
