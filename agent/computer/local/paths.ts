/**
 * Where the local tools (files, shell) may go. Everything is judged on the real path (links
 * followed), so a link inside an allowed folder cannot lead out of it.
 */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** `~/.loop` (next to settings.json). */
export function loopHome(): string {
  const p = process.env.LOOP_SETTINGS;
  return p ? dirname(p) : join(homedir(), ".loop");
}

/** The one folder the model may write in. */
export const workspaceDir = () => join(loopHome(), "workspace");

export interface Roots {
  /** Folders the model may read: the workspace, the user's skills, and the folder of every skill it loaded this turn. */
  read: () => string[];
  /** A skill's folder, once the model has loaded the skill. */
  addSkillDir: (dir: string) => void;
}

export function makeRoots(): Roots {
  const skillDirs = new Set<string>();
  return {
    read: () => [workspaceDir(), join(loopHome(), "skills"), ...skillDirs],
    addSkillDir: (d) => {
      if (d) skillDirs.add(d);
    },
  };
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** `p` is inside `root` (or is it), both as real paths. */
export function inside(root: string, p: string): boolean {
  const r = relative(real(root), p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/**
 * The real path of `p` (relative paths are taken from the first root), if it lies in one of the
 * roots. A path that does not exist yet (a file about to be written) is judged by the nearest
 * folder that does, so `..` and links cannot slip through the part that is missing.
 */
export function resolveIn(roots: string[], p: string): string {
  const raw = (p ?? "").trim();
  if (!raw) throw new Error("path 不能为空");
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(roots[0], raw);
  let head = abs;
  const tail: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  const full = join(real(head), ...tail);
  if (!roots.some((r) => inside(r, full))) {
    throw new Error(`「${p}」不在允许的目录里。能用的目录：${roots.map((r) => r.replace(homedir(), "~")).join("、")}`);
  }
  return full;
}

export function ensureWorkspace(): string {
  const d = workspaceDir();
  mkdirSync(d, { recursive: true });
  return d;
}
