import { useEffect, useState } from "react";
import { Approval, ApprovalAnswer, loop, onApproval, RISK } from "../api";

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
    try { await loop.extApprove(cur.id, d); } catch (e) { toast(String(e), true); }
    setQueue((q) => q.filter((x) => x.id !== cur.id));
    setBusy(false);
  };
  const what = cur.level === "exec" ? "执行" : "写入";
  return (
    <div className="apv" role="alertdialog" aria-label="需要你允许" aria-live="assertive">
      <div className="apv-h">
        <span className={`apv-ic ${cur.level}`} aria-hidden>{cur.level === "exec" ? "⚠" : "✎"}</span>
        <div className="apv-t">
          <b>Loop 想{what}：{cur.server} · {cur.tool}</b>
          <span className="dim">{RISK[cur.level]}类操作，你允许了才会做{queue.length > 1 ? ` · 还有 ${queue.length - 1} 个在等` : ""}</span>
        </div>
      </div>
      <pre className="apv-args" title="这次调用带的参数">{cur.args || "（没有参数）"}</pre>
      <div className="apv-b">
        <button className="btn pri" disabled={busy} onClick={() => answer("once")}>允许这一次</button>
        <button className="btn" disabled={busy} onClick={() => answer("thread")} title="这个话题里，这个操作不再问">这个话题都允许</button>
        <button className="btn gh" disabled={busy} onClick={() => answer("always")} title="以后都不再问；可以在「设置 → MCP」里收回">始终允许</button>
        <span className="sp" />
        <button className="btn danger" disabled={busy} onClick={() => answer("deny")}>不允许</button>
      </div>
    </div>
  );
}
