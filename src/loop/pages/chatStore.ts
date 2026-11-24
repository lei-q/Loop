import { useSyncExternalStore } from "react";
import { loop, Mention, MessageMeta, MessageView, onChatDelta } from "../api";

/**
 * 对话 state that outlives the page: which thread is open, the draft being typed, and
 * questions still waiting for an answer. Switching to another page and back shows the same
 * thread; an answer that arrives while you are away lands in its thread and shows when you
 * come back (with a dot on 对话 until then).
 */
export const TODAY = "__today";

/** `stream`: the answer so far, while Loop writes it (when the model streams). */
type Pending = { threadId: string; text: string; at: number; meta?: MessageMeta; stream?: string };
/** What goes with a message besides its text. */
export type AskOpts = { mentions?: Mention[]; skills?: { id: string; name: string }[]; files?: string[] };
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
onChatDelta(({ key, delta, reset }) => {
  const p = state.pending[key];
  if (!p) return;
  set({ pending: { ...state.pending, [key]: { ...p, stream: (reset ? "" : p.stream ?? "") + delta } } });
});

export function useChat(): State {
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
  const key = `p${Date.now()}`;
  const meta: MessageMeta = { skills: opts.skills?.map((k) => k.name), files: opts.files?.map((f) => f.split(/[\\/]/).pop() ?? f), mentions: opts.mentions?.map((m) => m.label) };
  set({ pending: { ...state.pending, [key]: { threadId: from, text: q, at: Date.now(), meta } }, draft: "" });
  try {
    const r = await loop.chat(from, q, { mentions: opts.mentions, skills: opts.skills?.map((k) => k.id), files: opts.files, streamKey: key });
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

export function clearError() {
  set({ error: undefined });
}

/** Questions still waiting in a thread ("" / TODAY = the new thread being created). */
export function pendingIn(sel: string): Pending[] {
  const id = sel === TODAY ? "" : sel;
  return Object.values(state.pending).filter((p) => p.threadId === id);
}
