import { useEffect, useState } from "react";
import { Approval, ApprovalAnswer, loop, onApproval, RISK } from "../api";
import { Icon } from "./icons";

/**
 * A tool wants to write or run something: this card asks, on whatever page the user is on (the
 * answer may be wanted while they look at something else). One at a time, the oldest first.
 * No answer in five minutes counts as a no (Loop says so by closing the card).
 */
export function ApprovalDock({ toast }: { toast: (t: string, bad?: boolean) => void }) {
  const [queue, setQueue] = useState<Approval[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => onApproval((a) => {
    setQueue((q) => (a.closed ? q.filter((x) => x.id !== a.id) : q.some((x) => x.id === a.id) ? q : [...q, a]));
  }), []);
  const cur = queue[0];
  if (!cur) return null;
  const answer = async (d: ApprovalAnswer) => {
    setBusy(true);
    try { await loop.extApprove(cur.id, d); setQueue(q=>q.filter(x=>x.id!==cur.id)); } catch (e) { toast(String(e), true); }
    setBusy(false);
  };
  const question = cur.kind === "computer-question" && cur.questions?.[0];
  const answerQuestion = async (text: string) => {
    setBusy(true);
    try { await loop.computerQuestionAnswer(cur.id, text); } catch (e) { toast(String(e), true); }
    setQueue((q) => q.filter((x) => x.id !== cur.id));
    setBusy(false);
  };
  const plan = cur.kind === "plan";
  const install = cur.kind === "install";
  const what = cur.level === "exec" ? "执行" : "写入";
  const once = plan || install || cur.tainted === true; // only this one time: nothing is remembered for the topic or for good
  return (
    <div className="apv" role="alertdialog" aria-label="需要你允许" aria-live="assertive">
      <div className="apv-h">
        <span className={`apv-ic ${cur.level}`} aria-hidden><Icon name={cur.level === "exec" ? "warning" : "edit"} size={16}/></span>
        <div className="apv-t">
          <b>{plan ? "执行计划" : install ? "Loop 想帮你安装下面这些" : `Loop 想${what}：${cur.server} · ${cur.tool}`}</b>
          <span className="dim">{plan ? "核对目标和操作范围，取消后可在原对话调整要求" : install ? "装之前先给你看里面有什么，你点了允许才装" : `${RISK[cur.level]}类操作，你允许了才会做`}{queue.length > 1 ? ` · 还有 ${queue.length - 1} 个在等` : ""}</span>
        </div>
      </div>
      {cur.tainted && <div className="dim" role="note">这次调用的参数可能来自刚读到的屏幕、网页或外部工具的内容（别人写的文字）：看清楚再允许。这类调用每次都要问你。</div>}
      <pre className="apv-args" title={install ? "要安装的内容" : "这次调用带的参数"}>{cur.args || "（没有参数）"}</pre>
      {question && <div className="apv-question"><b>{question.header || "Codex 想问你"}</b><p>{question.question}</p>{question.options?.map((o) => <button className="btn" disabled={busy} key={o.label} onClick={() => answerQuestion(o.label)}>{o.label}</button>)}{question.isOther !== false && <input disabled={busy} placeholder="输入你的回答，回车提交" onKeyDown={(e) => { if (e.key === "Enter" && e.currentTarget.value.trim()) answerQuestion(e.currentTarget.value.trim()); }} />}</div>}
      <div className="apv-b">
        <button className="btn pri" disabled={busy} onClick={() => answer("once")}>{plan ? "确认执行" : install ? "允许安装" : "允许这一次"}</button>
        {!once && <button className="btn" disabled={busy} onClick={() => answer("thread")} title="这个话题里，这个操作不再问">这个话题都允许</button>}
        {!once && <button className="btn gh" disabled={busy} onClick={() => answer("always")} title="以后都不再问，可以在设置的 MCP 页面收回">始终允许</button>}
        <span className="sp" />
        <button className="btn danger" disabled={busy} onClick={() => answer("deny")}>{plan ? "取消计划" : install ? "不装" : "不允许"}</button>
      </div>
    </div>
  );
}
