import { MobileThumbnail, enqueue, useQueue, removeUpload, restoreUploads } from "../files";
import { useCallback, useEffect, useRef, useState } from "react";
import { ago, type PhoneTask, loop, onErrand, type MessageView, type ThreadView } from "../../loop/api";
import { ChatQueue } from "../../loop/ui/ChatQueue";
import { ask, clearError, pendingIn, queueAction, queuedIn, reload, select, setDraft, shouldSubmitChatEnter, TODAY, useChat } from "../../loop/pages/chatStore";
import { singleQuestion } from "../../loop/phoneDecision";
import { states, threadOrder, threadState } from "../../loop/pages/threadList";
import type { ThreadFlag } from "../../loop/api";
import { ChatWork } from "../../loop/ui/ChatWork";
import { Markdown, ReplyImages } from "../../loop/ui/Markdown";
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
      {text.trim() ? <Markdown chat streaming text={text} /> : <span className="typing"><i /><i /><i /></span>}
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
  const [archived, setArchived] = useState(false);
  const [filing, setFiling] = useState(false);
  const [errands, setErrands] = useState<PhoneTask[]>([]);
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const sel = chat.sel;
  const draft=ctx.selfId+"|"+(chat.context?.key||sel);
  const uploads=useQueue().filter(x=>x.draft===draft);
  const waiting=uploads.some(x=>!x.assetId);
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

  const mine = pendingIn(sel);
  const queued = queuedIn(sel);
  const msgs: MessageView[] = chat.msgs[mine[0]?.actualThread ?? sel] ?? [];
  const theirs = inThread ? live[sel] : undefined;
  const asking = errands.some(e => e.threadId === sel && (e.status === "need_you" || (e.status === "asking" && e.question)));
  const queueing = !asking && (mine.length || theirs || queued.length || errands.some(e => e.threadId === sel && !["done", "failed", "stopped"].includes(e.status)));
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [msgs.length, mine.map((p) => p.stream?.length ?? 0).join(), theirs?.text.length, showing]);

  const send = async () => {
    // What is in the box right now, not the last value React heard about: a keyboard that is still composing a word
    // (or cancels the composition when focus moves) may not have reported it yet.
    const t = (box.current?.value ?? chat.draft).trim();
    if ((!t && !uploads.length) || ctx.offline || waiting) return;
    if (box.current) box.current.style.height = "auto";
    const sent = uploads;
    sent.forEach(x=>removeUpload(x,false));
    const result = await ask(t, () => { loadThreads(); ctx.bump(); }, { askId:singleQuestion(errands,sel), uploads: sent.map(({assetId,name})=>({assetId,name})) });
    if (result === null) restoreUploads(sent);
    if (inThread) { loadErrands(sel); }
  };
  const back = () => { setComposing(false); select(TODAY); loadThreads(); };

  if (!showing) {
    const visible = threads?.filter(t => !!t.archived === archived).sort(threadOrder);
    return (
      <div className="m-page">
        <div className="m-row"><h3 className="m-h" style={{ margin: 0 }}>{archived ? "已归档" : "对话"}</h3>
          <button className="m-link" onClick={() => setArchived(!archived)}>{archived ? "返回对话" : "已归档"}</button>
          <button className="m-btn pri" disabled={ctx.offline} onClick={() => { setArchived(false); setComposing(true); }}>新对话</button></div>
        {!threads && <div className="m-center dim">…</div>}
        {visible?.length === 0 && <div className="m-card dim" style={{ marginTop: 12 }}>{archived ? "暂无已归档对话" : "还没有对话"}</div>}
        {visible?.map(t => {
          const status = threadState(t, !!live[t.id] || pendingIn(t.id).length > 0, t.planStatus === "计划待核对");
          return (
          <button key={t.id} className="m-card m-tap" style={{ marginTop: 10 }} onClick={() => select(t.id)}>
            <div className="m-title">{t.pinned && !archived && "置顶 · "}{t.title}{chat.unread.includes(t.id) && <span className="m-dot" aria-label="有新回答" />}
              {status && <span className="m-note"> · {states[status][0]}</span>}</div>
            <div className="m-note dim">{t.sub} · {ago(t.lastAt)}</div>
          </button>
          );
        })}
      </div>
    );
  }

  const current = threads?.find(t => t.id === sel);
  const title = inThread ? current?.title ?? "对话" : "新对话";
  const changeFlag = async (flag: ThreadFlag) => {
    if (filing || !current) return;
    setFiling(true);
    try {
      await loop.threadFlag(current.id, flag, !current[flag]);
      setThreads(rows => rows?.map(t => t.id === current.id ? { ...t, [flag]: !current[flag] } : t) ?? null);
      if (flag === "archived") setArchived(!current.archived);
    } catch (e) { ctx.toast(words(e), true); }
    finally { setFiling(false); }
  };
  return (
    <div className="m-chat">
      <div className="m-chat-head">
        <button className="m-link" onClick={back}>‹ 对话</button>
        <span className="m-title">{title}</span>
        {current && !current.archived && <button className="m-link" disabled={filing || ctx.offline} onClick={()=>changeFlag("pinned")}>{current.pinned ? "取消置顶" : "置顶"}</button>}
        {current && <button className="m-link" disabled={filing || ctx.offline} onClick={()=>changeFlag("archived")}>{current.archived ? "取消归档" : "归档"}</button>}
      </div>
      <ChatWork refresh={ctx.bump} toast={ctx.toast} back={()=>ctx.pick("today")} disabled={ctx.offline}/>
      <div className="m-chat-body">
        {chat.context&&<details><summary>{chat.context.title}</summary><p style={{whiteSpace:"pre-line"}}>{chat.context.evidence}</p></details>}
        {msgs.map((m) => {
          const errand = errands.find((e) => e.messageId === m.id);
          return (
            <div key={m.id}>
              <div className={`m-msg ${m.role}`}><div>{m.role === "loop" ? <><ReplyImages images={m.images}/><Markdown chat text={m.text} /><DynamicWidget code={m.widget} theme={theme} /></> : m.text}</div></div>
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
            {!msgs.some(m => m.role === "user" && m.text === p.text && m.at >= p.at - 5000) && <div className="m-msg user"><div>{p.text}</div></div>}
            <Answer text={p.stream ?? ""} timeline={p.timeline} />
          </div>
        ))}
        {theirs && <Answer text={theirs.text} timeline={theirs.timeline} />}
        <div ref={end} />
      </div>
      <ChatQueue items={queued} act={queueAction} offline={ctx.offline}/>
      <div className="m-composer">
        {uploads.length > 0 && <div className="m-uploads">{uploads.map((f) => <span key={f.token}><MobileThumbnail item={f}/>{f.name} {f.assetId?"":f.error||Math.floor(100*f.done/(f.size||1))+"%"}<button onClick={()=>removeUpload(f,true)}>×</button></span>)}</div>}
        <textarea ref={box} rows={1} value={chat.draft} placeholder={ctx.offline ? "电脑不在线" : asking ? "回答 Loop 的问题" : "说点什么"} disabled={ctx.offline}
          onChange={(e) => { setDraft(e.target.value); e.currentTarget.style.height = "auto"; e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 120)}px`; }}
          onCompositionStart={() => { composingRef.current = true; setComposing(true); }} onCompositionEnd={() => { composingRef.current = false; setComposing(false); }}
          onKeyDown={(e) => { if (shouldSubmitChatEnter(e.key, e.shiftKey, e.nativeEvent.isComposing || composingRef.current)) { e.preventDefault(); void send(); } }} />
        <input id="mobile-chat-files" type="file" multiple accept="image/*,video/*,.pdf,.txt,.md,.csv,.json" hidden onChange={async (e) => {
          const picked = Array.from(e.target.files ?? []);
          e.currentTarget.value="";
          if(uploads.length+picked.length>10)return ctx.toast("每条消息最多 10 个附件",true);
          await enqueue(ctx,picked,draft);
        }} />
        <label className="m-btn" htmlFor="mobile-chat-files" aria-label="添加附件">📎</label>
        {/* Pressing it must not take focus from the box: the keyboard stays up, and a word being composed is committed, not dropped. */}
        <button className="m-btn pri" disabled={ctx.offline || waiting || (!chat.draft.trim() && !uploads.length)} onMouseDown={(e) => e.preventDefault()} onClick={send}>{queueing ? "排队" : "发送"}</button>
      </div>
    </div>
  );
}
