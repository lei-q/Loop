import { useCallback, useSyncExternalStore, type SetStateAction } from "react";
import { readSession } from "../operations";
import type { Ctx } from "../LoopApp";

export const ATTACH_EXT = [
  "heic",
  "heif",
  "bmp",
  "avif",
  "3gp",
  "mkv",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "pdf",
  "mp4",
  "mov",
  "m4v",
  "webm",
  "txt",
  "md",
  "csv",
  "tsv",
  "json",
  "yaml",
  "yml",
  "xml",
  "html",
  "log",
];
export function visibleDraft() {
  return document.querySelector<HTMLElement>("[data-file-draft]")?.dataset.fileDraft;
}
const watchers = new Set<() => void>();
const drafts = new Map<string, string[]>();
const pending = new Map<string, number>();
const notify = () => watchers.forEach((f) => f());
function subscribe(fn: () => void) {
  watchers.add(fn);
  return () => {
    watchers.delete(fn);
  };
}
function paths(id: string) {
  if (!drafts.has(id)) drafts.set(id, readSession("files." + id, [] as string[]));
  return drafts.get(id)!;
}
export function changeDraft(id: string, update: SetStateAction<string[]>) {
  const next = typeof update === "function" ? update(paths(id)) : update;
  drafts.set(id, next);
  try {
    sessionStorage.setItem("files." + id, JSON.stringify(next));
  } catch {
    /* keep in memory */
  }
  notify();
}
export function useFileDraft(id: string) {
  const files = useSyncExternalStore(subscribe, () => paths(id));
  const count = useSyncExternalStore(subscribe, () => pending.get(id) || 0);
  return [files, useCallback((v: SetStateAction<string[]>) => changeDraft(id, v), [id]), count] as const;
}
export function trackImport(id: string, delta: number) {
  const n = (pending.get(id) || 0) + delta;
  if (n > 0) pending.set(id, n);
  else pending.delete(id);
  notify();
}
export function attachFiles(ctx: Ctx, id: string, incoming: string[]) {
  const unique = [...new Set(incoming)].filter((p) => !paths(id).includes(p));
  const ok = unique.filter((p) => ATTACH_EXT.includes(p.split(".").pop()?.toLowerCase() || ""));
  const added = ok.slice(0, Math.max(0, 10 - paths(id).length));
  if (added.length) changeDraft(id, [...paths(id), ...added]);
  const problems = [
    unique.length > ok.length && "部分格式不支持对话",
    ok.length > added.length && "每条消息最多 10 个附件",
  ].filter(Boolean);
  if (problems.length) ctx.toast(problems.join(" · ") + "，未添加的文件仍可在原位置使用", true);
  else if (added.length)
    ctx.toast("已添加到" + (visibleDraft() === id ? "当前" : "原") + "对话草稿 · " + added.length + " 个文件");
  return added.length;
}
