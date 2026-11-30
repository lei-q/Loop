import { useSyncExternalStore } from "react";
import { loop, Mention, MessageMeta, MessageView, onChatDelta, ThinkingItem, ThinkLevel } from "../api";

/**
 * 对话 state that outlives the page: which thread is open, the draft being typed, and
 * questions still waiting for an answer. Switching to another page and back shows the same
 * thread; an answer that arrives while you are away lands in its thread and shows when you
 * come back (with a dot on 对话 until then).
 */
export const TODAY = "__today";

/**
 * `stream`: the answer so far, while Loop writes it (when the model streams). `timeline`: what it
 * thinks and looks up meanwhile (思考 on); `thinking`: it was asked to think (for「思考中…」when
 * nothing streams, e.g. with a PDF along).
 */
export type Pending = { threadId: string; text: string; at: number; meta?: MessageMeta; stream?: string; thinking?: boolean; timeline?: ThinkingItem[] };

/** The 思考 switch: on / off and 浅 / 中 / 深, the same in every topic, remembered. */
export type ThinkPref = { on: boolean; level: ThinkLevel };
export function thinkPref(): ThinkPref {
  try {
    const v = JSON.parse(localStorage.getItem("loop.think") ?? "null");
    if (v && typeof v.on === "boolean" && ["low", "medium", "high"].includes(v.level)) return v;
  } catch {
    /* unreadable: the default */
  }
  return { on: false, level: "medium" };
}
export function setThinkPref(p: ThinkPref) {
  localStorage.setItem("loop.think", JSON.stringify(p));
}
/** What goes with a message besides its text. */
export type AskOpts = { mentions?: Mention[]; skills?: { id: string; name: string }[]; files?: string[]; thinking?: ThinkLevel | null };
type State = {
  sel: string;
  draft: string;
  /** Asked, not answered yet (keyed by a temp id). Thread "" = a new thread being created. */
  pending: Record<string, Pending>;
  /** Threads with an answer you haven't looked at. */
  unread: string[];
  /** Messages per thread, kept so returning is instant. */
  msgs: Record<string, MessageView[]>;
  error?: string;
};

let state: State = {
  sel: sessionStorage.getItem("loop-chat-sel") ?? TODAY,
  draft: sessionStorage.getItem("loop-chat-draft") ?? "",
  pending: {},
  unread: [],
  msgs: {},
};
const subs = new Set<() => void>();
function set(p: Partial<State>) {
  state = { ...state, ...p };
  sessionStorage.setItem("loop-chat-sel", state.sel);
  sessionStorage.setItem("loop-chat-draft", state.draft);
  subs.forEach((f) => f());
}

// Streamed answers land in their question's pending entry (keyed like `ask` keys them).
// Subscribed on first use, not at import: the page (and `/?mock`'s stand-in events) is set up by then.
let listening = false;
function listenForDeltas() {
  if (listening) return;
  listening = true;
  onChatDelta(applyDelta);
}
function applyDelta({ key, delta, reset, thinking, step }: { key: string; delta: string; reset: boolean; thinking?: string; step?: string }) {
  const p = state.pending[key];
  if (!p) return;
  let timeline = p.timeline;
  if (thinking || step) {
    timeline = [...(timeline ?? [])];
    // Thinking comes before the answer text and the step in what Loop sends together.
    if (thinking) {
      const last = timeline[timeline.length - 1];
      if (last?.t === "think") timeline[timeline.length - 1] = { t: "think", text: last.text + thinking };
      else timeline.push({ t: "think", text: thinking });
    }
    if (step) timeline.push({ t: "step", label: step });
  }
  set({ pending: { ...state.pending, [key]: { ...p, timeline, stream: (reset ? "" : p.stream ?? "") + delta } } });
}

export function useChat(): State {
  listenForDeltas();
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
}

let visible = false;
/** The 对话 page tells us when it is on screen (to decide what is unread). */
export function setChatVisible(v: boolean) {
  visible = v;
  if (v && state.unread.includes(state.sel)) set({ unread: state.unread.filter((x) => x !== state.sel) });
}

export function select(id: string) {
  set({ sel: id, unread: state.unread.filter((x) => x !== id) });
  if (id !== TODAY) reload(id);
}

export function setDraft(t: string) {
  set({ draft: t });
}

export async function reload(id: string) {
  if (!id || id === TODAY) return;
  try {
    const m = await loop.messages(id);
    set({ msgs: { ...state.msgs, [id]: m } });
  } catch (e) {
    set({ error: String(e) });
  }
}

/**
 * Ask Loop. Runs to completion even if the page is closed meanwhile; the answer is stored in
 * the thread. Returns the thread id.
 */
export async function ask(text: string, onThreads?: () => void, opts: AskOpts = {}): Promise<string | null> {
  const q = text.trim();
  if (!q && !opts.files?.length) return null;
  const from = state.sel === TODAY ? "" : state.sel;
  // Unique across screens too: the computer and a phone may ask in the same millisecond, and the host tells them apart by key.
  const key = `p${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
  const meta: MessageMeta = { skills: opts.skills?.map((k) => k.name), files: opts.files?.map((f) => f.split(/[\\/]/).pop() ?? f), mentions: opts.mentions?.map((m) => m.label) };
  listenForDeltas();
  const think = opts.thinking ?? null;
  set({ pending: { ...state.pending, [key]: { threadId: from, text: q, at: Date.now(), meta, thinking: !!think } }, draft: "" });
  try {
    const r = await loop.chat(from, q, { mentions: opts.mentions, skills: opts.skills?.map((k) => k.id), files: opts.files, streamKey: key, thinking: think });
    const m = await loop.messages(r.threadId);
    const { [key]: _, ...rest } = state.pending;
    const following = state.sel === from || (from === "" && state.sel === TODAY);
    set({
      pending: rest,
      msgs: { ...state.msgs, [r.threadId]: m },
      // A brand-new thread opens if you're still waiting on it.
      sel: following ? r.threadId : state.sel,
      unread: following && visible ? state.unread : [...new Set([...state.unread, r.threadId])],
    });
    onThreads?.();
    return r.threadId;
  } catch (e) {
    const { [key]: _, ...rest } = state.pending;
    set({ pending: rest, error: String(e), draft: state.draft || q });
    return null;
  }
}

/** Is this stream key one of this screen's own questions (still waiting for its answer)? */
export function isOwnKey(key: string): boolean {
  return key in state.pending;
}

export function clearError() {
  set({ error: undefined });
}

/** Questions still waiting in a thread ("" / TODAY = the new thread being created). */
export function pendingIn(sel: string): Pending[] {
  const id = sel === TODAY ? "" : sel;
  return Object.values(state.pending).filter((p) => p.threadId === id);
}
