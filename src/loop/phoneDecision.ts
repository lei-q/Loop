import type { AskView, PhoneTask } from "./api";
import type { Discussion } from "./operations";

/** A reference is only useful together with its original thread. Never match a card by text. */
export function phoneDecision(a: AskView): Discussion | undefined {
  const p = a.payload;
  if (!p?.phoneBlocked || !Array.isArray(p.options) || !p.errandId || !p.threadId) return;
  return { askId: a.id, threadId: p.threadId, key: "ask:" + a.id, title: a.title, evidence: a.body };
}

export function singleQuestion(tasks: PhoneTask[], threadId: string) {
  const waiting = tasks.filter(t => t.threadId === threadId && (t.status === "asking" || t.status === "need_you"));
  return waiting.length === 1 ? waiting[0].question?.askId : undefined;
}
