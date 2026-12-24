import { useEffect, useState } from "react";
import type { Ctx } from "../LoopApp";
import { snapshotReader } from "../snapshot";
import { invoke } from "../transport";
import {
  type Board,
  type Change,
  type Template,
  type Row,
  type Key,
  type Rule,
  pure,
  hasTopic,
  presets,
  compile,
  asPatch,
  capabilities,
  jobs,
  keys,
} from "./model";

export const readBoard = () => invoke<Board>("loop_routines");
export const apply = (changes: Change[]) => invoke<void>("loop_apply_routines", { changes });
const snapshot = snapshotReader(readBoard);
export function useBoard(ctx: Ctx) {
  const [board, set] = useState<Board>();
  const [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    snapshot(ctx.today)
      .then((b) => {
        if (live) {
          set(b);
          fail("");
        }
      })
      .catch((e) => {
        if (live) fail(String(e));
      });
    return () => {
      live = false;
    };
  }, [ctx.today]);
  return { board, error };
}
export function offset(ctx: Ctx, id: string) {
  const phone = ctx.phones.find((p) => p.id === id);
  return phone?.timezoneOffsetMin ?? (phone?.region === "gl" ? -480 : 480);
}
export function needsSma(ctx: Ctx, changes: Change[]) {
  return (
    changes.some((c) =>
      c.edits.some(
        (e) =>
          e.enabled &&
          (e.skill === pure || (e.skill === "xhs.warmup" && !e.topics?.length && !c.before.jobs.some(hasTopic))),
      ),
    ) && !(ctx.sma.state?.ready && ctx.sma.state.scripts.some((id) => "sma." + id === pure))
  );
}
const storageKey = "loop.routines.v1";
type Preferences = { templates: Template[]; defaults: Record<string, Template>; hidden: Record<string, number> };
export function preferences(): Preferences {
  const empty = { templates: [], defaults: {}, hidden: {} };
  try {
    return { ...empty, ...JSON.parse(localStorage.getItem(storageKey) ?? "{}") };
  } catch {
    return empty;
  }
}
export function save(p: Preferences) {
  localStorage.setItem(storageKey, JSON.stringify(p));
}
export function catalog() {
  return [...preferences().templates, ...presets];
}
export function describe(k: Key, v: Rule) {
  if (k === "review")
    return v.schedule === "168" ? "每周日 23:00" : v.schedule === "24" ? "每天" : v.schedule + " 小时一次";
  const [spec, jitter] = v.schedule.split(" jitter ");
  const time = spec
    .replace(/^at /, "每天 ")
    .replace(/,/g, "、")
    .replace(/^every (\d+)h$/, "每 $1 小时")
    .replace(/^every (\d+)m$/, "每 $1 分钟");
  const extra = v.count
    ? " · " + v.count + (k === "reply" ? " 条" : " 篇")
    : v.seconds
      ? " · " + (v.seconds % 60 === 0 ? v.seconds / 60 + " 分钟" : v.seconds + " 秒")
      : "";
  return time + extra + (jitter ? " · 浮动 " + jitter.replace("m", " 分钟").replace("h", " 小时") : "");
}
export function rowStatus(r: Row) {
  if (r.status === "bad") return "需检查";
  if (r.status === "paused") return "账号暂停";
  if (r.hold.until) return "本周精简";
  if (r.jobs.some((j) => j.enabled && j.schedule !== "manual") || r.review?.enabled) return "运行中";
  return keys.some((k) => jobs(r, k).length) || r.review ? "已暂停" : "未设置";
}
export function allowed(t: Template, platform: string) {
  return capabilities(platform).some((k) => !!t.rules[k]);
}
export async function startNew(ctx: Ctx, id: string, t: Template | undefined) {
  if (!t) {
    ctx.toast("已添加账号，暂不开启日常托管");
    return;
  }
  try {
    const r = (await readBoard()).rows.find((x) => x.id === id);
    if (!r || r.jobs.length || r.review) throw Error("请在账号页核对原有任务");
    const change = compile(r, { ids: [id], patch: asPatch(t) });
    if (!change.edits.length) throw Error("当前平台没有匹配的日常");
    await apply([change]);
    ctx.toast("已添加账号并开启「" + t.name + "」");
  } catch (e) {
    ctx.toast("账号已添加，托管未变更。" + String(e), true);
  }
}
