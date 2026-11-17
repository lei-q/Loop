import { useState } from "react";
import type { TodayView } from "../api";
import type { Ctx } from "../LoopApp";

/** 对话 (MVP: simplified). Loop's proactive message is today's sentence; free chat comes later. */
export function Chat({ ctx, data }: { ctx: Ctx; data: TodayView | null }) {
  const [msgs, setMsgs] = useState<{ me: boolean; text: string }[]>([]);
  const [t, setT] = useState("");
  const send = () => {
    if (!t.trim()) return;
    setMsgs([...msgs, { me: true, text: t }, { me: false, text: "收到。对话功能还在做，现在可以在「账号 · 人设与记忆」里直接告诉我规矩，或者在操作轨迹里标「这一步不对」，我下次就会照做。" }]);
    setT("");
  };
  return (
    <div className="chat">
      <div className="msgs">
        <div className="m"><b>Loop</b><div>{data?.sentence ?? "…"}</div>
          {data && data.asks.length + data.drafts.length > 0 && <button className="btn sm" style={{ marginTop: 8 }} onClick={() => ctx.go({ page: "today" })}>去处理</button>}
        </div>
        {msgs.map((m, i) => <div key={i} className={`m ${m.me ? "me" : ""}`}>{m.text}</div>)}
      </div>
      <div className="in">
        <input autoFocus value={t} onChange={(e) => setT(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && send()} placeholder="和 Loop 说…" />
        <button className="btn pri" onClick={send}>发送</button>
      </div>
    </div>
  );
}
