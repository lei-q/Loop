import { useEffect, useRef, useState } from "react";
import type { TodayView } from "../api";
import type { WebWork } from "../browser";
import type { Pending } from "../pages/chatStore";
import type { LogoMood } from "./Logo";
import type { useTopActivity } from "./TopCommandBar";

type Moment = "completed" | "opportunity";

export function chatMood(pending: Pending[], approval: boolean): LogoMood | undefined {
  if (approval) return "waiting";
  // A user enabling thinking mode is not evidence of a model thinking event.
  if (pending.some(p => !p.stopping && p.phase === "think")) return "thinking";
  if (pending.some(p => !p.stopping)) return "observing";
}

// Snapshots are also read on navigation. An existing result is not a new event.
function moment(before: TodayView, now: TodayView): Moment | undefined {
  const previous = new Map(before.accounts.map(a => [a.id, a.status]));
  const ideas = new Set(before.cycle?.work.filter(w => w.state === "idea").map(w => w.id));
  if (now.accounts.some(a => a.status === "hot" && previous.has(a.id) && previous.get(a.id) !== "hot") ||
      now.cycle?.work.some(w => w.state === "idea" && !ideas.has(w.id) && w.updatedAt >= before.updatedAt &&
        now.asks.some(a => a.id === w.id))) return "opportunity";
  if (now.recent.some(r => r.status === "done" && !r.error && !r.recovered && r.endedAt &&
      r.endedAt >= before.updatedAt && !before.recent.some(old => old.id === r.id))) return "completed";
  if (now.cycle?.work.some(w => w.state === "tracking" && w.verification?.trim() &&
      before.cycle?.work.some(old => old.id === w.id && old.state === "verify"))) return "completed";
}

export function useLogoMood(today: TodayView | null, web: WebWork[] | undefined,
  activity: ReturnType<typeof useTopActivity>, pending: Pending[], approval: boolean): LogoMood | undefined {
  const previous = useRef<TodayView | null>(null);
  const lastWeb = useRef<WebWork[] | undefined>(undefined);
  const [flash, setFlash] = useState<{ mood: Moment }>();
  useEffect(() => {
    const before = previous.current, oldWeb = lastWeb.current;
    previous.current = today;
    lastWeb.current = web;
    if (!today || activity.failed || approval) { setFlash(undefined); return; }
    const event = before && before !== today && moment(before, today);
    const webDone = web !== oldWeb && web?.some(w => w.state === "done" &&
      oldWeb?.some(old => old.id === w.id && old.state === "running"));
    if (event || webDone) setFlash({ mood: event || "completed" });
  }, [today, web, activity.failed, approval]);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(undefined), 1400);
    return () => clearTimeout(timer);
  }, [flash]);

  const chat = chatMood(pending, approval);
  if (chat) return chat;
  if (!today || activity.failed) return;
  if (flash) return flash.mood;
  if (today.cycle?.work.some(w => w.state === "generating")) return "observing";
  if (today.asks.length || today.drafts.length || activity.items.some(item => !item.running && !item.phone?.waitingBack) ||
      web?.some(w => ["waiting", "held", "paused"].includes(w.state))) return "waiting";
  if (activity.items.some(item => item.running) || web?.some(w => w.state === "running")) return "observing";
  return activity.assigned ? "idle" : undefined;
}
