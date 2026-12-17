import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_ARCHIVE_AFTER_DAYS,
  DEFAULT_STALE_AFTER_DAYS,
  type LifecycleOptions,
  type LifecycleTransition,
  type SkillManager,
} from "./manager.ts";

/**
 * curator（P3，对照 Hermes 的 curator）：技能库的后台维护编排。
 *
 * - 默认 7 天一次（间隔由 `.curator.json` 的 lastRunAt 判断）：首次调用只记时钟、不立刻动技能库；
 * - `dryRun` 只算计划（哪些变成 stale、哪些归档），不落盘也不推进时钟；
 * - 真正的流转由 `SkillManager.lifecycle` 执行：只动系统自建技能（agent/curator）、置顶跳过、只归档不删除。
 * 这里不调模型（LLM 合并 pass 留待后续，先做确定性的生命周期维护）。
 */

export const DEFAULT_CURATOR_INTERVAL_HOURS = 7 * 24;

export interface CuratorState {
  lastRunAt: number | null;
  runCount: number;
}

export interface CuratorReport {
  at: number;
  dryRun: boolean;
  ran: boolean;
  reason?: "first_seen" | "not_due";
  transitions: LifecycleTransition[];
  skills: number;
}

export interface CuratorOptions extends LifecycleOptions {
  now: number;
  dryRun?: boolean;
  /** 跳过间隔门控（手动触发用）。 */
  force?: boolean;
  intervalHours?: number;
}

function statePath(root: string): string {
  return join(root, ".curator.json");
}

export function loadCuratorState(root: string): CuratorState {
  const file = statePath(root);
  if (!existsSync(file)) return { lastRunAt: null, runCount: 0 };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CuratorState>;
    return {
      lastRunAt: typeof raw.lastRunAt === "number" ? raw.lastRunAt : null,
      runCount: typeof raw.runCount === "number" ? raw.runCount : 0,
    };
  } catch {
    return { lastRunAt: null, runCount: 0 };
  }
}

export function saveCuratorState(root: string, state: CuratorState): void {
  mkdirSync(root, { recursive: true });
  const file = statePath(root);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, file);
}

export function runCurator(manager: SkillManager, root: string, opts: CuratorOptions): CuratorReport {
  const dryRun = opts.dryRun === true;
  const skills = manager.list().length;
  const lifecycleOpts: LifecycleOptions = {
    staleAfterDays: opts.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS,
    archiveAfterDays: opts.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS,
  };
  if (dryRun) {
    const transitions = manager.lifecycle(opts.now, lifecycleOpts, true);
    return { at: opts.now, dryRun: true, ran: false, transitions, skills };
  }
  const state = loadCuratorState(root);
  const intervalMs = (opts.intervalHours ?? DEFAULT_CURATOR_INTERVAL_HOURS) * 3_600_000;
  if (!opts.force) {
    if (state.lastRunAt === null) {
      // 首次观察：只记时钟，不立刻改动技能库
      saveCuratorState(root, { ...state, lastRunAt: opts.now });
      return { at: opts.now, dryRun: false, ran: false, reason: "first_seen", transitions: [], skills };
    }
    if (opts.now - state.lastRunAt < intervalMs) {
      return { at: opts.now, dryRun: false, ran: false, reason: "not_due", transitions: [], skills };
    }
  }
  const transitions = manager.lifecycle(opts.now, lifecycleOpts, false);
  saveCuratorState(root, { lastRunAt: opts.now, runCount: state.runCount + 1 });
  return { at: opts.now, dryRun: false, ran: true, transitions, skills };
}
