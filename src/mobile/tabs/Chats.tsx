import { useCallback, useEffect, useRef, useState } from "react";
import { ago, type PhoneTask, loop, onErrand, type MessageView, type ThreadView } from "../../loop/api";
import { ask, clearError, pendingIn, reload, select, setDraft, TODAY, useChat } from "../../loop/pages/chatStore";
import { Markdown } from "../../loop/ui/Markdown";
import { ErrandCard } from "../ErrandCard";
import { checkLive, useLive } from "../live";
import type { MCtx } from "../MobileApp";
import { words } from "../Toast";

/** The steps Loop took while answering (「查看 @树语」…), as small lines under the answer. */
function Steps({ items }: { items?: { t: string; label?: string; text?: string }[] }) {
  const steps = (items ?? []).filter((i) => i.t === "step");
  const thinking = (items ?? []).some((i) => i.t === "think");
  if (!steps.length && !thinking) return null;
  return <div className="m-steps">{steps.slice(-4).map((s, i) => <div key={i}>· {s.label}</div>)}{thinking && !steps.length && <div>思考中…</div>}</div>;
}

function Answer({ text, timeline }: { text: string; timeline?: { t: string; label?: string; text?: string }[] }) {
  return (
    <div className="m-msg loop"><div>
      {text.trim() ? <Markdown text={text} /> : <span className="typing"><i /><i /><i /></span>}
      <Steps items={timeline} />
    </div></div>
  );
}

/** 对话: your topics with Loop. The same threads as on the computer: start one here, carry on one started there. */
export function Chats({ ctx }: { ctx: MCtx }) {
  const chat = useChat();
  const live = useLive();
  const [threads, setThreads] = useState<ThreadView[] | null>(null);
  const [errands, setErrands] = useState<PhoneTask[]>([]);
  const [composing, setComposing] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const sel = chat.sel;
  const inThread = sel !== TODAY;
  const showing = inThread || composing;

  const loadThreads = useCallback(() => { loop.threads().then(setThreads).catch((e) => ctx.toast(words(e), true)); }, [ctx]);
  const loadErrands = useCallback((id: string) => { loop.errands(id).then(setErrands).catch(() => setErrands([])); }, []);
  useEffect(() => { loadThreads(); }, [ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!inThread) return;
    reload(sel); loadErrands(sel); void checkLive(sel);
  }, [sel, ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => onErrand((e) => { if (e.threadId === sel) loadErrands(sel); }), [sel, loadErrands]);
  useEffect(() => { if (chat.error) { ctx.toast(words(chat.error), true); clearError(); } }, [chat.error]); // eslint-disable-line react-hooks/exhaustive-deps

  const msgs: MessageView[] = inThread ? chat.msgs[sel] ?? [] : [];
  const mine = pendingIn(sel);
  const theirs = inThread ? live[sel] : undefined;
  const asking = errands.some((e) => e.status === "asking");
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [msgs.length, mine.map((p) => p.stream?.length ?? 0).join(), theirs?.text.length, showing]);

  const send = async () => {
    // What is in the box right now, not the last value React heard about: a keyboard that is still composing a word
    // (or cancels the composition when focus moves) may not have reported it yet.
    const t = (box.current?.value ?? chat.draft).trim();
    if (!t || ctx.offline) return;
    if (box.current) box.current.style.height = "auto";
    await ask(t, () => { loadThreads(); ctx.bump(); });
    if (inThread) { loadErrands(sel); }
  };
  const back = () => { setComposing(false); select(TODAY); loadThreads(); };

  if (!showing) {
    return (
      <div className="m-page">
        <div className="m-row"><h3 className="m-h" style={{ margin: 0 }}>对话</h3><button className="m-btn pri" disabled={ctx.offline} onClick={() => setComposing(true)}>新对话</button></div>
        {!threads && <div className="m-center dim">…</div>}
        {threads && threads.length === 0 && <div className="m-card dim" style={{ marginTop: 12 }}>还没有对话</div>}
        {threads?.map((t) => (
          <button key={t.id} className="m-card m-tap" style={{ marginTop: 10 }} onClick={() => select(t.id)}>
            <div className="m-title">{t.title}{chat.unread.includes(t.id) && <span className="m-dot" aria-label="有新回答" />}{live[t.id] && <span className="m-note up"> · 正在回答</span>}</div>
            <div className="m-note dim">{t.sub} · {ago(t.lastAt)}</div>
          </button>
        ))}
      </div>
    );
  }

  const title = inThread ? threads?.find((t) => t.id === sel)?.title ?? "对话" : "新对话";
  return (
    <div className="m-chat">
      <div className="m-chat-head"><button className="m-link" onClick={back}>‹ 对话</button><span className="m-title">{title}</span></div>
      <div className="m-chat-body">
        {msgs.map((m) => {
          const errand = errands.find((e) => e.messageId === m.id);
          return (
            <div key={m.id}>
              <div className={`m-msg ${m.role}`}><div>{m.role === "loop" ? <Markdown text={m.text} /> : m.text}</div></div>
              {m.role === "loop" && m.steps && m.steps.length > 0 && <div className="m-steps">{m.steps.slice(-4).map((s, i) => <div key={i}>· {s}</div>)}</div>}
              {errand && <ErrandCard e={errand} offline={ctx.offline} toast={ctx.toast} onChange={() => loadErrands(sel)} />}
              {!errand && m.action?.kind === "do" && !m.action.done && (
                <div className="m-card"><div className="m-from">Loop 想在手机上做</div><div className="m-title">{m.action.goal}</div>
                  <div className="m-acts"><button className="m-btn pri" disabled={ctx.offline} onClick={async () => { try { await loop.errandStart(m.id); loadErrands(sel); } catch (e) { ctx.toast(words(e), true); } }}>开始</button></div></div>
              )}
              {!errand && m.action && m.action.kind !== "do" && m.action.label && <div className="m-note dim m-chip">{m.action.label} · 在电脑上确认</div>}
            </div>
          );
        })}
        {mine.map((p, i) => (
          <div key={i}>
            <div className="m-msg user"><div>{p.text}</div></div>
            <Answer text={p.stream ?? ""} timeline={p.timeline} />
          </div>
        ))}
        {theirs && <Answer text={theirs.text} timeline={theirs.timeline} />}
        <div ref={end} />
      </div>
      <div className="m-composer">
        <textarea ref={box} rows={1} value={chat.draft} placeholder={ctx.offline ? "电脑不在线" : asking ? "回答 Loop 的问题" : "说点什么"} disabled={ctx.offline}
          onChange={(e) => { setDraft(e.target.value); e.currentTarget.style.height = "auto"; e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 120)}px`; }} />
        {/* Pressing it must not take focus from the box: the keyboard stays up, and a word being composed is committed, not dropped. */}
        <button className="m-btn pri" disabled={ctx.offline || !chat.draft.trim()} onMouseDown={(e) => e.preventDefault()} onClick={send}>发送</button>
      </div>
    </div>
  );
}
