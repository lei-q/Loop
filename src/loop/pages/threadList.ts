import type { ThreadView } from "../api";

export function threadOrder(a: ThreadView, b: ThreadView) {
  const priority = (t: ThreadView) => t.pinned && !t.archived ? 1 : 0;
  return priority(b) - priority(a) || b.lastAt - a.lastAt;
}

export const states = {
  running: ["执行中", "play"],
  done: ["已完成", "check"],
  failed: ["失败", "warning"],
  waiting: ["待确认", "clock"],
  paused: ["已暂停", "clock"],
  stopped: ["已停止", "stop"],
  queued: ["排队中", "clock"],
  pending: ["待继续", "clock"],
  replying: ["回复中", "chat"],
  replied: ["已回复", "check"],
} as const;

function taskState(status?: string | null) {
  switch (status) {
    case "asking": case "waiting": case "need_you": case "held": return "waiting";
    case "cancelled": case "stopped": return "stopped";
    case "yielded": case "paused": return "paused";
    case "running": case "queued": case "pending": case "done": case "failed": return status;
  }
}

export function threadState(t: ThreadView, replying: boolean, review: boolean, cycle?: string) {
  if (review) return "waiting";
  const task = taskState(t.taskStatus);
  if (task && !["done", "failed", "stopped", "pending"].includes(task)) return task;
  if (replying) return "replying";
  if (t.replyStatus === "failed" || t.replyStatus === "stopped") return t.replyStatus;
  if (cycle === "generating" || cycle === "preparing" || cycle === "queued") return "running";
  if (cycle === "failed") return "failed";
  if (task) return task;
  if (cycle === "reviewed" || cycle === "closed") return "done";
  if (cycle === "review" || cycle === "waiting" || cycle === "approved") return "waiting";
  if (!t.planStatus && !cycle) return t.replyStatus ?? undefined;
}
