/**
 * An answer being written for someone else's question: you open a thread on the phone while the
 * computer (or another phone) is asking Loop in it. Shows what has streamed so far and follows the
 * rest, then reads the thread again when the answer is stored.
 *
 * Our own questions are not handled here: `chatStore` keeps those (it knows its stream keys).
 */
import { useSyncExternalStore } from "react";
import { ChatDelta, loop, onChatDelta, onChatDone, onChatStart, ThinkingItem } from "../loop/api";
import { isOwnKey, reload } from "../loop/pages/chatStore";

export type Live = { key: string; threadId: string; text: string; timeline: ThinkingItem[]; seq: number };

/** Fold one delta into an answer (a `reset` starts the text over: what came before was a step). */
export function fold(l: Live, d: Pick<ChatDelta, "delta" | "reset" | "thinking" | "step" | "seq">): Live {
  const timeline = [...l.timeline];
  if (d.thinking) {
    const last = timeline[timeline.length - 1];
    if (last?.t === "think") timeline[timeline.length - 1] = { t: "think", text: last.text + d.thinking };
    else timeline.push({ t: "think", text: d.thinking });
  }
  if (d.step) timeline.push({ t: "step", label: d.step });
  return { ...l, text: (d.reset ? "" : l.text) + (d.delta ?? ""), timeline, seq: d.seq ?? l.seq + 1 };
}

let live: Record<string, Live> = {};
const subs = new Set<() => void>();
const set = (next: Record<string, Live>) => { live = next; subs.forEach((f) => f()); };

/** Deltas that arrive while the snapshot of a turn we joined late is still on its way. */
const waiting = new Map<string, ChatDelta[]>();

async function joinLate(threadId: string, first: ChatDelta) {
  if (waiting.has(threadId)) { waiting.get(threadId)!.push(first); return; }
  waiting.set(threadId, [first]);
  try {
    const snap = await loop.chatInflight(threadId);
    const buffered = waiting.get(threadId) ?? [];
    if (snap && !isOwnKey(snap.key)) {
      let l: Live = { key: snap.key, threadId, text: snap.text, timeline: snap.timeline, seq: snap.seq };
      // Only what came after the snapshot: the rest is already in it.
      for (const d of buffered) if (d.key === snap.key && (d.seq ?? 0) > l.seq) l = fold(l, d);
      set({ ...live, [threadId]: l });
    }
  } catch { /* offline: the next delta tries again */ }
  finally { waiting.delete(threadId); }
}

let started = false;
function start() {
  if (started) return;
  started = true;
  onChatStart(({ key, threadId }) => {
    if (isOwnKey(key)) return;
    set({ ...live, [threadId]: { key, threadId, text: "", timeline: [], seq: 0 } });
    reload(threadId); // the question is stored already
  });
  onChatDelta((d) => {
    const tid = d.threadId;
    if (!tid || isOwnKey(d.key)) return;
    const cur = live[tid];
    if (cur && cur.key === d.key) {
      if ((d.seq ?? 0) > cur.seq) set({ ...live, [tid]: fold(cur, d) });
    } else void joinLate(tid, d);
  });
  onChatDone(({ key, threadId }) => {
    if (live[threadId]?.key === key) { const { [threadId]: _, ...rest } = live; set(rest); }
    reload(threadId);
  });
}

/** The answers being written for other screens' questions, by thread. */
export function useLive(): Record<string, Live> {
  start();
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => live);
}

/** Catch a turn already under way when a thread is opened (before any delta arrives). */
export async function checkLive(threadId: string) {
  start();
  if (live[threadId] || waiting.has(threadId)) return;
  try {
    const snap = await loop.chatInflight(threadId);
    if (snap && !isOwnKey(snap.key) && !live[threadId]) set({ ...live, [threadId]: { key: snap.key, threadId, text: snap.text, timeline: snap.timeline, seq: snap.seq } });
  } catch { /* offline */ }
}
