import { useState } from "react";
import { ComputerTask, loop } from "../api";
export function ComputerTaskCard({ task, onChange }: { task: ComputerTask; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const live = task.status === "queued" || task.status === "running" || task.status === "waiting";
  const stop = async () => { setBusy(true); try { await loop.computerTaskStop(task.id); onChange(); } finally { setBusy(false); } };
  const remove = async () => { setBusy(true); try { if (live) await loop.computerTaskStop(task.id); await loop.computerTaskDelete(task.id); onChange(); } finally { setBusy(false); } };
  return <div className="ncard task" data-testid="computer-task-card">
    <div className="tx"><div className="h"><span className={`pd ${live ? "or" : ""}`} />电脑任务 · {task.status === "queued" ? "排队中" : task.status === "running" ? "Codex 正在处理" : task.status === "done" ? "做完了" : task.status === "stopped" ? "已停止" : "没做成"}</div>
      <h4>{task.goal}</h4>{task.steps.length > 0 && <div className="task-steps">{task.steps.slice(-5).map((s: string, i: number) => <span className="task-step" key={i}>{s}</span>)}</div>}
      {task.result && <p>{task.result}</p>}{task.error && <p className="task-err">{task.error}</p>}
      <div className="acts">
        {live && <button className="btn sm" disabled={busy} onClick={stop}>停止</button>}
        <button className="btn sm gh" disabled={busy} onClick={remove}>删除</button>
        <span className="dim mono">{task.model ?? "Codex"}</span>
      </div>
    </div></div>;
}
