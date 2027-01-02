import { useRef, useState } from "react";
import { createProject, createSnapshot, exportContext, importContextFile, projectList, renameProject, restoreSnapshot, snapshotList, switchProject, type Snapshot } from "./board";
import { Tool } from "./Media";

export function Projects({ close }: { close(): void }) {
  const [projects, setProjects] = useState(projectList());
  const [snapshots, setSnapshots] = useState<Snapshot[]>(snapshotList());
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  function refresh() { setProjects(projectList()); setSnapshots(snapshotList()); }
  async function exportAll() { setExporting(true); setError(""); try { await exportContext(); } catch (e) { setError(String(e)); } finally { setExporting(false); } }
  async function importAll(input: File) { setImporting(true); setError(""); try { await importContextFile(input); refresh(); close(); } catch (e) { setError(String(e)); } finally { setImporting(false); } }
  return <div className="ag-projects ag-panel">
    <header><strong>项目与快照</strong><Tool name="close" label="关闭项目" click={close}/></header>
    <div className="ag-project-current">
      {renaming ? <input autoFocus value={name} onChange={e => setName(e.target.value)} onKeyDown={e => {
        if (e.key === "Enter") { renameProject(name); setRenaming(false); refresh(); }
      }} /> : <b>{projects.find(p => p.id === localStorage.getItem("loop-aigc-project") || "default")?.name || "我的画布"}</b>}
      <button onClick={() => { setName(projects.find(p => p.id === (localStorage.getItem("loop-aigc-project") || "default"))?.name || ""); setRenaming(true); }}>重命名</button>
    </div>
    <h4>项目</h4>
    <div className="ag-project-list">{projects.map(p => <button key={p.id} className={p.id === (localStorage.getItem("loop-aigc-project") || "default") ? "on" : ""} onClick={() => void switchProject(p.id).then(close)}>{p.name}<small>{new Date(p.updatedAt).toLocaleDateString("zh-CN")}</small></button>)}</div>
    <div className="ag-project-new"><input placeholder="新项目名称" value={name} onChange={e => setName(e.target.value)} /><button onClick={() => void createProject(name).then(() => { setName(""); refresh(); close(); })}>新建项目</button></div>
    <h4>当前项目快照</h4>
    <div className="ag-snapshot-actions"><button onClick={() => { createSnapshot("手动快照"); refresh(); }}>保存快照</button><button disabled={exporting} onClick={() => void exportAll()}>{exporting ? "打包中…" : "导出完整上下文"}</button><button disabled={importing} onClick={() => picker.current?.click()}>{importing ? "导入中…" : "导入上下文"}</button><input ref={picker} hidden type="file" accept=".json,application/json" onChange={e => { const input = e.target.files?.[0]; if (input) void importAll(input); e.currentTarget.value = ""; }}/></div>
    {error && <p className="ag-error">{error}</p>}
    {snapshots.length ? <div className="ag-snapshot-list">{snapshots.map(s => <button key={s.id} onClick={() => void restoreSnapshot(s).then(() => { refresh(); close(); })}><span>{s.name}</span><small>{new Date(s.at).toLocaleString("zh-CN")}</small></button>)}</div> : <p className="ag-muted">还没有快照</p>}
  </div>;
}
