import { useState } from "react";
import { loop, type PhoneTask } from "../loop/api";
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
  const q = e.status === "asking" ? e.question : null;
  return (
    <div className="m-card m-errand">
      <div className="m-from">交代的事 · {e.mode === "sma" && e.status === "asking" && !q ? "已排队" : STATUS[e.status]}</div>
      <div className="m-title">{e.goal}</div>
      {e.steps.length > 0 && !over && <div className="m-note dim">{e.steps.slice(-3).join(" › ")}</div>}
      {q && <div className="m-body strong">{q.text}</div>}
      {q?.options && q.options.length > 0 && (
        <div className="m-acts">{q.options.map((o) => <button key={o} className="m-btn" disabled={offline || busy} onClick={() => run(() => loop.errandAnswer(e.id, o, q.pendingActionId))}>{o}</button>)}</div>
      )}
      {q && !(q.options && q.options.length) && <div className="m-note dim">在下面输入框里回答。</div>}
      {e.status === "need_you" && <div className="m-note warn">{e.question?.text} {e.question?.why} {e.question?.completionCondition} 到「手机」页接管，处理完交还，再点「好了，继续」。</div>}
      {e.status === "done" && e.result && <div className="m-body">{e.result}</div>}
      {(e.status === "failed" || e.status === "stopped") && e.error && <div className="m-note dn">{e.error}</div>}
      <div className="m-acts">
        {e.status === "need_you" && <button className="m-btn pri" disabled={offline || busy} onClick={() => run(() => loop.errandContinue(e.id))}>好了，继续</button>}
        {!/^已点击提交|^提交结果未确认|^引擎没有提供可核验/.test(e.error ?? "") && (e.status === "paused" || e.status === "failed" || e.status === "stopped") && <button className="m-btn" disabled={offline || busy} onClick={() => run(() => loop.errandContinue(e.id))}>接着做</button>}
        {(e.status === "running" || e.status === "asking" || e.status === "need_you") && <button className="m-btn" disabled={offline || busy} onClick={() => run(() => loop.errandStop(e.id))}>停止</button>}
      </div>
    </div>
  );
}
