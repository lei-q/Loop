import { useEffect, useState } from "react";
import { type Approval, loop, onApproval, RISK } from "../loop/api";
import { computerAction, isComputerApproval } from "../loop/computerApproval";
import { words } from "./Toast";

/**
 * A tool wants to write or run something on the computer: ask, on whatever tab you are on. One at a
 * time, the oldest first. No answer in five minutes counts as a no (the computer closes the card).
 * 「始终允许」 is permanent, so it is only offered on the computer.
 *
 * Only questions that arrive while the app is connected show here: one asked while the phone was away is
 * not replayed (the computer gives up on it after five minutes anyway).
 */
export function ApprovalSheet({ toast, offline }: { toast: (m: string, err?: boolean) => void; offline: boolean }) {
  const [queue, setQueue] = useState<Approval[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => onApproval((a) => setQueue((q) => (a.closed ? q.filter((x) => x.id !== a.id) : q.some((x) => x.id === a.id) ? q : [...q, a]))), []);
  const cur = queue[0];
  if (!cur) return null;
  const answer = async (d: "once" | "deny") => {
    setBusy(true);
    try { await loop.extApprove(cur.id, d); setQueue(q=>q.filter(x=>x.id!==cur.id)); } catch (e) { toast(words(e), true); }
    setBusy(false);
  };
  const computer = isComputerApproval(cur) ? computerAction(cur) : null;
  const plan = cur.kind === "plan";
  const install = cur.kind === "install";
  const what = cur.level === "exec" ? "执行" : "写入";
  return (
    <div key={cur.id} className="m-sheet" role="alertdialog" aria-label="需要你允许">
      <div className="m-title">{computer ? computer.title : plan ? "执行计划" : install ? "Loop 想帮你安装下面这些" : `Loop 想${what}：${cur.server} · ${cur.tool}`}</div>
      <div className="m-note dim">{computer ? computer.reason : plan ? "核对目标和操作范围，取消后可在原对话调整要求" : install ? "装之前先给你看里面有什么" : `${RISK[cur.level]}类操作，你允许了才会做`}{queue.length > 1 ? ` · 还有 ${queue.length - 1} 个在等` : ""}</div>
      {computer ? <>
        {computer.scope.map(line=><div className="m-note" key={line}>{line}</div>)}
        <div className="m-note dim">{computer.notice}</div>
        <details><summary>查看操作详情</summary><pre className="m-args">{cur.args}</pre></details>
      </> : <pre className="m-args">{cur.args || "（没有参数）"}</pre>}
      <div className="m-acts">
        <button className="m-btn pri" disabled={busy || offline} onClick={() => answer("once")}>{plan ? "确认执行" : install ? "允许安装" : "允许这一次"}</button>
        <button className="m-btn" disabled={busy} onClick={() => answer("deny")}>{plan ? "取消计划" : install ? "不装" : "不允许"}</button>
      </div>
    </div>
  );
}
