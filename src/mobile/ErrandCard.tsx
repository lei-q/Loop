import { useState } from "react";
import { loop, type PhoneTask } from "../loop/api";
import { decide } from "../loop/pages/chatStore";
import { words } from "./Toast";

const STATUS: Record<PhoneTask["status"], string> = {
  running: "正在手机上做…", asking: "Loop 在问你", need_you: "需要你在手机上处理", paused: "暂停了", done: "做完了", failed: "没做成", stopped: "已停止",
};

/** 交代的事 in a thread: what it is doing, what it asks, and the buttons that answer it. */
export function ErrandCard({ e, offline, onChange, toast }: { e: PhoneTask; offline: boolean; onChange: () => void; toast: (m: string, err?: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await fn(); onChange(); } catch (x) { toast(words(x), true); } finally { setBusy(false); }
  };
  const over = e.status === "done" || e.status === "failed" || e.status === "stopped";
  const q = e.status === "asking" || e.question?.askId ? e.question : null;
  return (
    <div className="m-card m-errand">
      <div className="m-from">交代的事 · {e.mode === "sma" && e.status === "asking" && !q ? "已排队" : STATUS[e.status]}</div>
      <div className="m-title">{e.goal}</div>
      {e.steps.length > 0 && !over && <div className="m-note dim">{e.steps.slice(-3).join(" › ")}</div>}
      {q && <div className="m-body strong">{q.text}</div>}
      {q?.why && <div className="m-note dim">{q.why}</div>}
      {q?.askId && e.status === "need_you" && <div className="m-note warn">{q.completionCondition} 到「手机」页接管，处理完交还，再点「已处理，继续」。</div>}
      {q?.options && q.options.length > 0 && (
        <div className="m-acts">{q.options.map((o) => <button key={o} className="m-btn" disabled={offline || busy} onClick={() => run(() => q.askId ? decide(q.askId,e.threadId,o) : loop.errandAnswer(e.id, o))}>{o}</button>)}</div>
      )}
      {q && !(q.options && q.options.length) && <div className="m-note dim">在下面输入框里回答。</div>}
      {!q?.askId && e.status === "need_you" && <div className="m-note warn">{e.question?.text} {e.question?.why} {e.question?.completionCondition} 到「手机」页接管，处理完交还，再点「好了，继续」。</div>}
      {(e.status === "done" || e.status === "stopped" || e.status === "asking" || e.status === "paused") && e.result && <div className="m-body">{e.result}</div>}
      {(e.status === "failed" || e.status === "stopped") && e.error && <div className="m-note dn">{e.error}</div>}
      <div className="m-acts">
        {!q?.askId && e.status === "need_you" && <button className="m-btn pri" disabled={offline || busy} onClick={() => run(() => loop.errandContinue(e.id))}>好了，继续</button>}
        {(e.mode !== "sma" || e.retryMetrics) && (e.status === "paused" || e.status === "failed" || e.status === "stopped") && <button className="m-btn" disabled={offline || busy} onClick={() => run(() => loop.errandContinue(e.id))}>接着做</button>}
        {!q?.askId && (e.status === "running" || e.status === "asking" || e.status === "need_you") && <button className="m-btn" disabled={offline || busy} onClick={() => run(() => loop.errandStop(e.id))}>停止</button>}
      </div>
    </div>
  );
}
