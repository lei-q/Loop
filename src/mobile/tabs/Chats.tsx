import { useEffect, useState } from "react";
import { ago, loop, type MessageView, type ThreadView } from "../../loop/api";
import type { MCtx } from "../MobileApp";
import { words } from "../Toast";

/** 对话: your conversations with Loop (reading for now; writing from the phone is the next step). */
export function Chats({ ctx }: { ctx: MCtx }) {
  const [threads, setThreads] = useState<ThreadView[] | null>(null);
  const [open, setOpen] = useState<ThreadView | null>(null);
  const [msgs, setMsgs] = useState<MessageView[]>([]);
  useEffect(() => { loop.threads().then(setThreads).catch((e) => ctx.toast(words(e), true)); }, [ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (open) loop.messages(open.id).then(setMsgs).catch((e) => ctx.toast(words(e), true)); }, [open, ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps

  if (open) {
    return (
      <div className="m-page">
        <button className="m-link" onClick={() => setOpen(null)}>‹ 对话</button>
        <h3 className="m-h">{open.title}</h3>
        {msgs.map((m) => <div key={m.id} className={`m-msg ${m.role}`}><div>{m.text}</div></div>)}
        <p className="m-note dim">在手机上发消息：下一步。现在可以在电脑上继续这段对话，这里会同步。</p>
      </div>
    );
  }
  if (!threads) return <div className="m-center dim">…</div>;
  return (
    <div className="m-page">
      <h3 className="m-h">对话</h3>
      {threads.length === 0 && <div className="m-card dim">还没有对话</div>}
      {threads.map((t) => (
        <button key={t.id} className="m-card m-tap" onClick={() => setOpen(t)}>
          <div className="m-title">{t.title}</div>
          <div className="m-note dim">{t.sub} · {ago(t.lastAt)}</div>
        </button>
      ))}
    </div>
  );
}
