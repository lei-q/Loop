import { useEffect, useMemo, useRef, useState } from "react";
import { useViewState } from "../../../../spaces/sdk";
import { loop, type CleanupFolder, type CleanupFile, type CleanupListing, type TaskHistory } from "../../api";
import { SectionHead } from "../../ui/kit";
import { Icon } from "../../ui/icons";
import "./Cleanup.css";
import { UserError } from "../../ui/developerMode";

const names = { workspace: "任务产出", runs: "运行记录", logs: "应用日志" };
const pageSize = 50;
const sum = (files: CleanupFile[]) => files.reduce((n, f) => n + f.bytes, 0);
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short", hour12: false });
const taskStatus: Record<string,string> = { done: "已完成", failed: "失败", cancelled: "已取消", stopped: "已停止" };

function HistoryCleanup({ busy, onBusy }: { busy: boolean; onBusy: (value: boolean) => void }) {
  const [data,setData] = useState<TaskHistory>();
  const [selected,setSelected] = useState<Set<string>>(new Set());
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const load = async () => { try { setError(""); setData(await loop.cleanupHistory({op:"preview"})); } catch(e) { setError("历史任务读取失败，请刷新重试。"+String(e)); } };
  useEffect(() => { void load(); }, []);
  const toggle = (key:string) => setSelected(old => { const next=new Set(old); next.has(key)?next.delete(key):next.add(key); return next; });
  const clear = async () => {
    if (!data || !selected.size || !confirm(`确认清除 ${selected.size} 条已结束任务？账号、设备、对话、定时安排和发布记录会保留。`)) return;
    onBusy(true); setError("");
    try { const next=await loop.cleanupHistory({op:"clear",keys:[...selected],previous:data.undo?.token??null}); setData(next);setSelected(new Set());setNotice("历史任务已清除，可在本次页面内撤销"); }
    catch(e){setError("清除失败，任务状态可能已变化，请刷新后重试。"+String(e));}
    finally{onBusy(false)}
  };
  const undo = async () => { if(!data?.undo)return; onBusy(true); try{setData(await loop.cleanupHistory({op:"undo",token:data.undo.token}));setNotice("已恢复最近一次清理的任务");}catch(e){setError("撤销失败，请刷新后重试。"+String(e));}finally{onBusy(false)} };
  const all = data?.entries??[];
  return <section className="card set-card cleanup-history" aria-label="历史任务">
    <div className="cleanup-history-head"><div><h3>历史任务</h3><p>这里清除的是任务记录，不会删除账号、设备、对话或定时安排。正在执行、待确认和仍被发布记录引用的任务会自动保留。</p></div>
      <div className="cleanup-actions"><button className="btn sm" disabled={busy} onClick={()=>void load()}><Icon name="refresh" size={14}/>刷新</button>{data?.undo&&<button className="btn sm" disabled={busy} onClick={()=>void undo()}>撤销上次清理</button>}</div></div>
    {error&&<div role="alert" className="cleanup-error"><UserError error={error} /></div>}{notice&&<div role="status">{notice}</div>}
    {!data?<p>正在统计历史任务…</p>:<>
      <div className="cleanup-history-summary"><strong>{all.length}</strong> 条可清除 · <strong>{data.protected}</strong> 条已保护 {selected.size>0&&<>· 已选 {selected.size} 条 <button className="plain" onClick={()=>setSelected(new Set())}>取消选择</button></>}</div>
      {all.length>0&&<div className="cleanup-history-actions"><button className="btn sm" disabled={busy} onClick={()=>setSelected(new Set(all.map(x=>x.key)))}>全选可清除</button><button className="btn sm cleanup-delete" disabled={busy||!selected.size} onClick={()=>void clear()}>清除所选历史任务</button></div>}
      <div className="cleanup-history-list">{all.length===0?<p className="dim">没有可清除的历史任务。</p>:all.map(item=><label className="cleanup-history-row" key={item.key}><input type="checkbox" checked={selected.has(item.key)} disabled={busy} onChange={()=>toggle(item.key)}/><span><b>{item.label||"未命名任务"}</b><small>{taskStatus[item.status]||item.status}{item.at?" · "+date.format(item.at):""}</small></span></label>)}</div>
    </>}
  </section>;
}

function size(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i++; }
  return Number(bytes.toFixed(i === 0 ? 0 : bytes < 10 ? 2 : 1)) + " " + units[i];
}
function share(part: number, total: number) {
  const pct = part / total * 100;
  return pct > 0 && pct < 0.01 ? "<0.01%" : Number(pct.toFixed(pct < 1 ? 2 : 1)) + "%";
}

function Overview({ groups, folder, busy, onChange }: {
  groups: CleanupListing[]; folder: CleanupFolder; busy: boolean; onChange: (folder: CleanupFolder) => void;
}) {
  const totals = groups.map(g => ({ ...g, bytes: sum(g.files) }));
  const total = totals.reduce((n, g) => n + g.bytes, 0);
  const partial = groups.some(g => g.incomplete);
  const { capacity, volume } = groups[0];
  const sameDisk = volume && groups.every(g => g.volume === volume && g.capacity === capacity);
  return <section className="card set-card cleanup-overview" aria-label="本机记录占用">
    <div className="cleanup-total">
      <span>{partial ? "已统计" : "本机记录"}</span>
      <strong>{size(total)}</strong>
      <span>{groups.reduce((n, g) => n + g.files.length, 0)} 个文件</span>
      {!partial && sameDisk && capacity !== null && capacity > 0 && <span>合计占所在磁盘 {share(total, capacity)}</span>}
    </div>
    {!partial && total > 0 && <div className="cleanup-bar" aria-hidden>
      {totals.map(g => <span key={g.folder} data-folder={g.folder} style={{width: g.bytes / total * 100 + "%"}} />)}
    </div>}
    <div className="cleanup-groups" role="group" aria-label="按目录查看文件">
      {totals.map(g => <button type="button" key={g.folder} aria-pressed={folder === g.folder}
        data-folder={g.folder} disabled={busy} onClick={() => onChange(g.folder)}>
        <span>{names[g.folder]}</span>
        <b>{g.incomplete && !g.files.length ? "读取失败" : size(g.bytes)}</b>
        <span>{g.incomplete ? "统计不完整" : g.files.length + " 个文件"}
          {!partial && total > 0 && " · " + share(g.bytes, total)}</span>
      </button>)}
    </div>
  </section>;
}

function Files({ group, busy, onDelete }: {
  group: CleanupListing; busy: boolean; onDelete: (files: CleanupFile[]) => Promise<void>;
}) {
  const key = "cleanup-" + group.folder;
  const [query, setQuery] = useViewState(key + "-query", "");
  const [page, setPage] = useViewState(key + "-page", 0);
  const [ids, setIds] = useViewState(key + "-selection", new Set<string>());
  const [openError, setOpenError] = useState("");
  const [opening, setOpening] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLElement>(null);
  const { files, capacity, available } = group;
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return term ? files.filter(f => f.path.toLowerCase().includes(term)) : files;
  }, [files, query]);
  const pages = Math.ceil(filtered.length / pageSize);
  const current = Math.max(0, Math.min(pages - 1, page));
  const rows = filtered.slice(current * pageSize, (current + 1) * pageSize);
  const enabled = rows.filter(f => !f.locked);
  const checked = enabled.filter(f => ids.has(f.id)).length;
  const selected = files.filter(f => !f.locked && ids.has(f.id));
  const selectedBytes = size(sum(selected));
  const title = names[group.folder];
  const removable = files.filter(f => !f.locked);
  function changePage(next: number) {
    setPage(next);
    if (panel.current && panel.current.getBoundingClientRect().top < 0) {
      panel.current.scrollIntoView({ block: "start" });
    }
  }
  function toggle(items: CleanupFile[], on: boolean) {
    const next = new Set(ids);
    for (const item of items) {
      if (on) next.add(item.id);
      else next.delete(item.id);
    }
    setIds(next);
  }
  function confirmDelete(items: CleanupFile[]) {
    if (!items.length) return;
    setIds(new Set(items.map(item => item.id)));
    requestAnimationFrame(() => dialog.current?.showModal());
  }
  async function open(id?: string) {
    setOpenError("");
    setOpening(true);
    try { await loop.cleanupOpen(group.folder, id); }
    catch (e) { setOpenError(String(e)); panel.current?.scrollIntoView({ block: "start" }); }
    finally { setOpening(false); }
  }
  return <section ref={panel} className="card set-card cleanup-files" aria-label={title + "文件"}>
    <div className="cleanup-line">
      <div className="cleanup-path">
        <h3>{title}</h3>
        <span>{group.path}</span>
      </div>
      <button className="btn" onClick={() => open()} disabled={opening}><Icon name="folder" size={16}/>打开文件夹</button>
    </div>
    {openError && <div role="alert"><UserError error={openError} /></div>}
    <div className="cleanup-disk">
      {capacity && capacity > 0 && available !== null ? <>
        {!group.incomplete && <b>此目录占磁盘 {share(sum(files), capacity)}</b>}
        <span>磁盘已用 {size(capacity - available)}（{share(capacity - available, capacity)}）</span>
        <span>可用 {size(available)} / 共 {size(capacity)}</span>
      </> : "无法读取所在磁盘容量"}
    </div>
    {group.incomplete && <div role="alert">部分文件无法读取，请检查目录权限后刷新。</div>}
    {(files.length > 0 || query) && <div className="cleanup-line cleanup-tools">
      <input type="search" aria-label="搜索文件名或路径" placeholder="搜索文件名或路径" value={query}
        onChange={e => {setQuery(e.target.value); changePage(0);}}/>
      <div className="cleanup-actions">
        {removable.length > 0 && <button className="btn sm" disabled={busy} onClick={() => confirmDelete(removable)}>清理此类可删除文件</button>}
        {selected.length > 0 && <>
          <span aria-live="polite">已选 {selected.length} 个 · {selectedBytes}
            {selected.length > checked && "（含其他页或筛选外 " + (selected.length - checked) + " 个）"}</span>
          <button className="btn sm gh" disabled={busy} onClick={() => setIds(new Set())}>取消选择</button>
        </>}
        <button className="btn cleanup-delete" disabled={busy || !selected.length} onClick={() => confirmDelete(selected)}>
          <Icon name="trash" size={15}/>清理所选
        </button>
      </div>
    </div>}
    {rows.length ? <>
      <div className="cleanup-row cleanup-head">
        <label><input type="checkbox" aria-label="全选本页可清理文件" disabled={busy || !enabled.length}
          ref={el => { if (el) el.indeterminate = checked > 0 && checked < enabled.length; }}
          checked={checked > 0 && checked === enabled.length} onChange={e => toggle(enabled, e.target.checked)} />
          {pages > 1 ? "全选本页" : "文件"}{query && " · " + filtered.length + " 个"}</label>
        <span>修改时间</span><span>大小 ↓</span>
      </div>
      {rows.map(f => {
        const split = Math.max(f.path.lastIndexOf("/"), f.path.lastIndexOf("\\"));
        return <div key={f.id} className="cleanup-entry">
          <label className="cleanup-row cleanup-item">
            <input type="checkbox" aria-label={f.path} checked={!f.locked && ids.has(f.id)}
              disabled={busy || f.locked} onChange={e => toggle([f], e.target.checked)}/>
            <span className="cleanup-name" title={f.path}>
              {f.locked && <b>使用中</b>}{f.path.slice(split + 1)}
              {split >= 0 && <small>{f.path.slice(0, split)}</small>}
            </span>
            <span className="cleanup-date">{date.format(f.modified)}</span>
            <span>{size(f.bytes)}</span>
          </label>
          <button className="btn sm gh" aria-label={"定位 " + f.path} title="在文件夹中显示"
            disabled={opening} onClick={() => open(f.id)}><Icon name="folder" size={16}/></button>
        </div>;
      })}
      {pages > 1 && <div className="cleanup-actions cleanup-pages">
        <button className="btn sm" disabled={!current} onClick={() => changePage(current - 1)}>上一页</button>
        {current + 1} / {pages}
        <button className="btn sm" disabled={current + 1 === pages} onClick={() => changePage(current + 1)}>下一页</button>
      </div>}
    </> : !group.incomplete && <div className="set-empty dim">
      {query ? <>没有匹配的文件 <button className="btn sm" onClick={() => setQuery("")}>清空搜索</button></> : "此目录暂无文件"}
    </div>}
    <dialog className="card cleanup-confirm" ref={dialog} aria-labelledby="cleanup-confirm-title">
      <h3 id="cleanup-confirm-title">永久删除 {selected.length} 个文件？</h3>
      <p>{title} · {selectedBytes}。文件不会进入回收站，历史记录中的关联文件将无法打开。</p>
      {selected.length <= 20 ? <ul>{selected.map(f => <li key={f.id}>{f.path}</li>)}</ul> : <p>将删除 {selected.length} 个文件，共 {selectedBytes}。详细文件清单可展开查看。</p>}
      {selected.length > 20 && <details><summary>查看文件清单</summary><ul>{selected.map(f => <li key={f.id}>{f.path}</li>)}</ul></details>}
      <div className="cleanup-actions">
        <button className="btn" onClick={() => dialog.current?.close()}>取消</button>
        <button className="btn cleanup-delete" disabled={busy} onClick={() => {
          dialog.current?.close();
          panel.current?.parentElement?.scrollTo({ top: 0 });
          void onDelete(selected);
        }}>永久删除</button>
      </div>
    </dialog>
  </section>;
}

export function Cleanup() {
  const [folder, setFolder] = useViewState<CleanupFolder>("cleanup-folder", "workspace");
  const [groups, setGroups] = useState<CleanupListing[]>([]);
  const [busy, setBusy] = useState("正在统计…");
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [historyBusy,setHistoryBusy]=useState(false);
  const seq = useRef(0);
  async function refresh() {
    const request = ++seq.current;
    setBusy("正在统计…");
    setError("");
    try {
      const data = await loop.cleanupScan();
      if (request === seq.current) setGroups(data);
    } catch (e) {
      if (request === seq.current) setError("读取失败，请刷新重试。" + String(e));
    } finally {
      if (request === seq.current) setBusy("");
    }
  }
  useEffect(() => { void refresh(); return () => { seq.current++; }; }, []);
  async function remove(files: CleanupFile[]) {
    setBusy("正在清理…");
    setResult("");
    setError("");
    try {
      const {count, bytes, failed} = await loop.cleanupDelete(folder, files.map(f => f.id));
      setResult(names[folder] + "已清理 " + count + " 个文件，共 " + size(bytes) + "。"
        + (failed ? failed + " 个未删除，文件可能已变化、被占用或没有权限。请核对后重试。" : ""));
      await refresh();
    } catch (e) {
      setError("清理失败，请刷新后重试。" + String(e));
      setBusy("");
    }
  }
  const active = groups.find(g => g.folder === folder);
  return <>
    <SectionHead title="记录清理" sub="按用途整理本机历史信息，不需要逐个打开文件。">
      <button className="btn" disabled={!!busy} onClick={() => {setResult(""); void refresh();}}>
        <Icon name="refresh" size={15}/>{busy || "刷新"}
      </button>
    </SectionHead>
    {error && <div role="alert" className="cleanup-error"><UserError error={error} /></div>}
    <HistoryCleanup busy={!!busy||historyBusy} onBusy={setHistoryBusy}/>
    {active && <>
      <Overview groups={groups} folder={folder} busy={!!busy} onChange={f => { setFolder(f); setResult(""); }} />
      {result && <div role="status">{result}</div>}
      <Files key={folder} group={active} busy={!!busy || !!error} onDelete={remove} />
    </>}
  </>;
}
