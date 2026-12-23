import { useCallback, useEffect, useRef, useState } from "react";
import { ago, type ChatUpload, type PhoneTask, loop, onErrand, type MessageView, type ThreadView } from "../../loop/api";
import { ask, clearError, pendingIn, reload, select, setDraft, TODAY, useChat } from "../../loop/pages/chatStore";
import { ChatWork } from "../../loop/ui/ChatWork";
import { Markdown } from "../../loop/ui/Markdown";
import { DynamicWidget } from "../../loop/ui/DynamicWidget";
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
  const theme = document.documentElement.classList.contains("light") ? "light" : "dark";
  const chat = useChat();
  const live = useLive();
  const [threads, setThreads] = useState<ThreadView[] | null>(null);
  const [errands, setErrands] = useState<PhoneTask[]>([]);
  const [composing, setComposing] = useState(false);
  const [uploads, setUploads] = useState<ChatUpload[]>([]);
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
    if ((!t && !uploads.length) || ctx.offline) return;
    if (box.current) box.current.style.height = "auto";
    const sent = uploads;
    setUploads([]);
    const result = await ask(t, () => { loadThreads(); ctx.bump(); }, { uploads: sent });
    if (result === null) setUploads(sent);
    if (inThread) { loadErrands(sel); }
  };
  const back = () => { setUploads([]); setComposing(false); select(TODAY); loadThreads(); };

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
      <ChatWork refresh={ctx.bump} toast={ctx.toast} back={()=>ctx.pick("today")} disabled={ctx.offline}/>
      <div className="m-chat-body">
        {chat.context&&<details><summary>{chat.context.title}</summary><p style={{whiteSpace:"pre-line"}}>{chat.context.evidence}</p></details>}
        {msgs.map((m) => {
          const errand = errands.find((e) => e.messageId === m.id);
          return (
            <div key={m.id}>
              <div className={`m-msg ${m.role}`}><div>{m.role === "loop" ? <><Markdown text={m.text} /><DynamicWidget code={m.widget} theme={theme} /></> : m.text}</div></div>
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
        {uploads.length > 0 && <div className="m-uploads">{uploads.map((f) => <span key={f.name}>{f.name}<button onClick={() => setUploads((xs) => xs.filter((x) => x !== f))}>×</button></span>)}</div>}
        <textarea ref={box} rows={1} value={chat.draft} placeholder={ctx.offline ? "电脑不在线" : asking ? "回答 Loop 的问题" : "说点什么"} disabled={ctx.offline}
          onChange={(e) => { setDraft(e.target.value); e.currentTarget.style.height = "auto"; e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 120)}px`; }} />
        <input id="mobile-chat-files" type="file" multiple accept="image/*,video/*,.pdf,.txt,.md,.csv,.json" hidden disabled={ctx.offline} onChange={async (e) => {
          const picked = Array.from(e.target.files ?? []);
          const total = uploads.reduce((n, f) => n + f.data.length, 0);
          const next: ChatUpload[] = [];
          let bytes = total;
          for (const file of picked) {
            if (bytes + file.size > 30 * 1024 * 1024) { ctx.toast("附件总大小不能超过 30 MB", true); break; }
            const raw = new Uint8Array(await file.arrayBuffer());
            let binary = "";
            for (let i = 0; i < raw.length; i += 0x8000) binary += String.fromCharCode(...raw.subarray(i, i + 0x8000));
            next.push({ name: file.name, mediaType: file.type || undefined, data: btoa(binary) });
            bytes += file.size;
            if (next.length + uploads.length >= 10) break;
          }
          setUploads((xs) => [...xs, ...next]);
          e.currentTarget.value = "";
        }} />
        <label className="m-btn" htmlFor="mobile-chat-files" aria-label="添加附件">📎</label>
        {/* Pressing it must not take focus from the box: the keyboard stays up, and a word being composed is committed, not dropped. */}
        <button className="m-btn pri" disabled={ctx.offline || (!chat.draft.trim() && !uploads.length)} onMouseDown={(e) => e.preventDefault()} onClick={send}>发送</button>
      </div>
    </div>
  );
}
