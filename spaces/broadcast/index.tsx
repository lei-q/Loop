import { useEffect, useRef, useState } from "react";
import type { PostCheck, PostReceipt, SpaceAccount, SpaceProps } from "../sdk";
import "./style.css";

const labels = { running: "等待或执行中", asking: "等待回复", need_you: "需要接管", paused: "已暂停", done: "任务完成", failed: "任务失败", stopped: "已停止" };
type Delivery = PostReceipt & { label: string };
type Publisher = NonNullable<SpaceProps["publish"]>;
const historyKey = "loop.broadcast.last.v1";
const label = (a: SpaceAccount) => `${a.platformName} · ${a.handle}（${a.phone}）`;

function DeliveryRow({ job, publish }: { job: Delivery; publish: Publisher }) {
  const [status, setStatus] = useState<Awaited<ReturnType<Publisher["status"]>>>();
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    let timer: number;
    const update = async () => {
      try {
        const result = await publish.status(job);
        if (cancelled) return;
        setStatus(result);
        setError("");
        if (["done", "failed", "stopped"].includes(result.state)) return;
      } catch (e) { if (!cancelled) setError(String(e)); }
      if (!cancelled) timer = window.setTimeout(update, 2500);
    };
    void update();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [job, publish.status]);
  return <div className="bc-row">
    <div><b>{job.label}</b><small data-state={status?.state}>{error || (status ? labels[status.state] : "读取任务中…")}{status?.detail && ` · ${status.detail}`}</small></div>
    <button className="btn sm" onClick={() => publish.openThread(job.threadId)}>查看对话</button>
  </div>;
}

export default function Broadcast({ accounts = [], addAccount, publish }: SpaceProps) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [jobs, setJobs] = useState<Delivery[]>(() => {
    try { return JSON.parse(localStorage.getItem(historyKey) || "[]"); } catch { return []; }
  });
  const confirm = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<PostCheck>();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const request = useRef(0);
  const available = accounts.filter(a => !a.blocked);
  const targets = available.filter(a => selected.includes(a.id));
  const platforms = new Set(targets.map(a => a.platform)).size;
  const all = targets.length === available.length && targets.length > 0;
  const ready = !!body.trim() && targets.length > 0 && !busy;
  if (!publish) return <p>此版本缺少发帖能力，请更新 Loop。</p>;
  const pick = async () => {
    try {
      const list = await publish.pickMedia();
      if (!list.length) return;
      if (list.length > 9 || (list.length > 1 && list.some(f => /\.(mov|mp4)$/i.test(f)))) throw new Error("请选择最多 9 张图片或 1 个视频");
      setFiles(list); setError("");
    } catch (e) { setError(String(e)); }
  };
  const post = { accountIds: targets.map(a => a.id), title, body, files };
  const changed = report && (targets.length !== report.rows.length || report.rows.some((row,i) => {
    const a = targets[i];
    return row.accountId !== a?.id || row.handle !== a.handle || row.platform !== a.platform;
  }));
  const blocked = report?.rows.filter(row => row.blocked.length).length ?? 0;
  const needsReview = report?.rows.some(row => row.review.length);
  const canSubmit = ready && report?.fingerprint && !changed && !blocked && (!needsReview || reviewed);
  const check = async () => {
    if (!ready || checking) return;
    const id = ++request.current;
    setReport(undefined); setChecking(true); setReviewed(false); setCheckError(""); setError("");
    if (!confirm.current?.open) confirm.current?.showModal();
    try {
      const result = await publish.check(post);
      if (id === request.current) setReport(result);
    } catch (e) { if (id === request.current) setCheckError(String(e)); }
    finally { if (id === request.current) setChecking(false); }
  };
  const send = async () => {
    if (!canSubmit || !report) return;
    setBusy(true); setError("");
    try {
      const receipts = await publish.submit(post, report.fingerprint);
      confirm.current?.close();
      const batch = receipts.map(r => ({ ...r, label: label(targets.find(a => a.id === r.accountId)!) }));
      setJobs(batch); setSelected([]); setTitle(""); setBody(""); setFiles([]);
      try { localStorage.setItem(historyKey, JSON.stringify(batch)); } catch { setError("任务已提交，记录请在对话中查看。"); }
    } catch (e) { setReport(undefined); setCheckError(String(e)); } finally { setBusy(false); }
  };
  return <div className="bc-space">
    <header><h1>全平台发帖</h1><p>写一次，发到选中的社媒账号。</p></header>
    <div className="bc-layout">
      <section className="bc-editor">
        <input aria-label="标题" disabled={busy} placeholder="标题（选填）" value={title} onChange={e => setTitle(e.target.value)} />
        <textarea aria-label="正文" disabled={busy} value={body} placeholder="写下想分享的内容…" onChange={e => setBody(e.target.value)} />
        {files.map(f => <div className="bc-file" key={f}>{f.split(/[\\/]/).pop()}<button disabled={busy} onClick={() => setFiles(files.filter(x => x !== f))}>移除</button></div>)}
        <footer><button className="btn sm" onClick={pick} disabled={busy}>
          <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" fill="none" strokeWidth="1.5"><rect x="2" y="3" width="16" height="14" rx="3"/><path d="m3 14 5-5 4 4 2-2 4 4"/><circle cx="13.5" cy="7" r="1"/></svg>
          {files.length ? "重新选择" : "添加图片或视频"}</button><span>{[...body].length} 字</span></footer>
      </section>
      <section className="bc-list">
        <div className="bc-row"><h2>发布账号</h2><button disabled={!available.length || busy} onClick={() => setSelected(all ? [] : available.map(a => a.id))}>{all ? "取消全选" : "全选可用账号"}</button></div>
        {accounts.map(a => <label key={a.id} className="bc-target">
          <input type="checkbox" disabled={!!a.blocked || busy} checked={!a.blocked && selected.includes(a.id)} onChange={e => setSelected(e.target.checked ? [...selected, a.id] : selected.filter(x => x !== a.id))}/>
          <span><b>{a.handle}</b><small>{a.platformName} · {a.phone}{a.blocked && ` · ${a.blocked}`}</small></span>
        </label>)}
        {!accounts.length && <p>先在手机上登录，再添加账号。</p>}
        <button disabled={busy} onClick={addAccount}>＋ 添加账号</button>
      </section>
    </div>
    <div className="bc-actions"><div><b>{platforms} 个平台，{targets.length} 个账号</b><small>请确认手机已登录对应账号。各平台支持的内容格式可能不同。</small></div>
      <button className="btn pri" disabled={!ready} onClick={check}>{busy ? "复核中…" : "发布前检查"}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!!jobs.length && <section className="bc-history"><h2>最近一次发帖</h2>{jobs.map(job => <DeliveryRow key={job.taskId} job={job} publish={publish}/>)}</section>}
    <dialog ref={confirm} aria-label="发布前检查" onCancel={e => { if (busy) e.preventDefault(); }}
      onClose={() => { request.current++; setChecking(false); setReport(undefined); }}>
      <h2>发布前检查</h2>
      <p aria-live="polite">{checking ? "正在检查手机、应用和账号，请稍候…" : busy ? "正在复核，确认无变化后提交…" :
        blocked ? `${blocked} 个账号暂时无法发布。处理后重新检查，或返回修改选择。` :
        report && !changed ? `共 ${targets.length} 个账号。确认后会操作手机直接发帖。` : "尚未提交，请重新检查。"}</p>
      {(checkError || changed) && <p role="alert">{checkError || "所选账号已变化，请重新检查。"}</p>}
      {!changed && report?.rows.map((row,i) => <div key={row.accountId} className="bc-check">
        <b>{label(targets[i])}</b>
        {row.blocked.map(reason => <small key={reason} data-state="failed">无法发布 · {reason}</small>)}
        {row.review.map(reason => <small key={reason} data-state="review">请核对 · {reason}</small>)}
        {!row.blocked.length && !row.review.length && <small data-state="done">检查通过</small>}
      </div>)}
      <p className="bc-preview">{title && `${title}\n`}{body}</p>
      {!!files.length && <p>{files.map(f => f.split(/[\\/]/).pop()).join("、")}</p>}
      {!changed && !blocked && needsReview && <label className="bc-review">
        <input type="checkbox" disabled={busy} checked={reviewed} onChange={e => setReviewed(e.target.checked)} />已逐一核对登录身份和以上待确认项
      </label>}
      <footer>
        <button className="btn gh" disabled={busy} onClick={() => confirm.current?.close()}>返回修改</button>
        <button className="btn sm" disabled={!ready || checking} onClick={check}>重新检查</button>
        <button className="btn pri" disabled={!canSubmit} onClick={send}>确认发布</button>
      </footer>
    </dialog>
  </div>;
}
