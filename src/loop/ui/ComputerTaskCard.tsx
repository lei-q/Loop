import { useState } from "react";
import { ComputerTask, loop } from "../api";
import { Markdown } from "./Markdown";
import { userFacingError } from "./userFacing";
import { DeveloperDetails, useDeveloperMode } from "./developerMode";

const labels = {
  queued: "排队中", running: "正在处理", waiting: "等你确认",
  done: "处理结束", stopped: "已停止", failed: "未完成",
};
function outcome(task:ComputerTask) {
  if (task.status === "failed") {
    if (/未找到本次导出的新 output\.mp4/.test(task.error||"")) return "没有找到这次导出的视频，请检查素材和导出设置。";
    if (/拒绝|denied|rejected by user/i.test(task.error||"")) return "操作未获允许。可以调整要求后再试。";
    return userFacingError(task.error || "");
  }
  if (task.status === "stopped") return task.error && !task.error.includes("用户停止") ? userFacingError(task.error) : "";
  if (task.status !== "done") return task.goal.split(/[。；：\n]/)[0].slice(0,54);
  if (task.outputFiles?.length && /^已核验本次 MP4/.test(task.result??"")) return "";
  const text = task.result?.trim() ?? "";
  if (!text) return task.outputFiles?.length ? "" : "没有收到可展示的结果。";
  // A successful worker exit doesn't imply that all requested work succeeded.
  const sentences = text.split(/(?<=[。！？])|\n/);
  const lead = sentences.find(s=>/未完成|无法|未找到|没有找到|缺少|阻碍|未获|被拒绝/.test(s))
    ?? sentences.find(s=>s.trim() && !/^(?:#|[|`{])/.test(s)) ?? "";
  const clean = lead.replace(/[*`]/g,"").replace(/^#+\s*/,"").trim();
  return clean.length>110 ? clean.slice(0,108)+"…" : clean;
}
export function ComputerTaskCard({ task, onChange, children }: {
  task: ComputerTask; onChange: () => void; children?:React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [open, expand] = useState(false);
  const developerMode = useDeveloperMode();
  const live = ["queued","running","waiting"].includes(task.status);
  const stop = async () => {
    setBusy(true);
    try { await loop.computerTaskStop(task.id); onChange(); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  const summary = outcome(task);
  const result = task.result?.replace(/^已核验本次 MP4 文件和视频流，内容是否达标需另核对。\{[^\n]*\}/,"已核验视频文件，内容请在预览中确认。");
  return <section id={"computer-"+task.id} className={"computer-result "+task.status} data-testid="computer-task-card">
    <header><strong>{task.status==="done" && task.outputFiles?.length ? "已生成文件" : "电脑任务 · "+labels[task.status]}</strong>
      {result && result!==summary && <button className="plain result-more" aria-expanded={open} onClick={()=>expand(!open)}>{open?"收起结果":"查看完整结果"}</button>}
      {live && <button className="btn sm" disabled={busy} onClick={stop}>{busy?"停止中…":"停止"}</button>}
    </header>
    {error && <p role="alert">停止失败，请核对任务状态后重试。</p>}
    {summary && !open && <p>{summary}</p>}
    {children}
    {open && result && <div className="reply-prose"><Markdown text={result}/></div>}
    {developerMode && <details><summary>{task.status==="failed"?"查看原因与过程":"执行详情"}</summary>
      {task.error && <DeveloperDetails error={task.error} label="查看原始错误" />}
      <p>{task.goal}</p>{task.steps.map((s,i)=><div key={i}>{s}</div>)}
    </details>}
  </section>;
}
