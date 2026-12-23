import { useEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from "react";
import type { Post, PostCheck, SpaceAccount, SpaceProps } from "../sdk";
import { historyKey, readSaved, saveChanges, type Delivery, type GroupState, type Groups } from "./storage";
import { adaptDraft, type Draft } from "./adapt";
import { canAuthorizeBatch, canAuthorizeReport } from "./guards";
import "./style.css";

type Publisher = NonNullable<SpaceProps["publish"]>;
type CheckEntry = { post: Post; report: PostCheck };
const labels: Record<string, string> = { running: "已提交 · 执行中", asking: "等待回复", need_you: "需要接管", paused: "已暂停", done: "任务完成 · 待验证", failed: "任务失败", stopped: "已停止" };
const emptyDraft = (): Draft => ({ title: "", body: "", tags: "", files: [], cover: "" });
const accountLabel = (a: SpaceAccount) => `${a.platformName} · ${a.handle}（${a.phone}）`;
const isVideo = (file?: string) => !!file && /\.(mov|mp4|webm)$/i.test(file);
const durationLabel = (seconds: number) => [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(n => String(n).padStart(2,"0")).join(":");
type Surface = "feed" | "reel" | "video" | "timeline" | "note";
const formats: Record<string, [Surface, string, string]> = {
  xhs: ["note", "3:4", "笔记"], pinterest: ["note", "2:3", "Pin"],
  tiktok: ["reel", "9:16", "短视频"], douyin: ["reel", "9:16", "短视频"],
  channels: ["reel", "9:16", "视频号"], kuaishou: ["reel", "9:16", "短视频"],
  instagram: ["feed", "4:5", "信息流"], youtube: ["video", "16:9", "标准视频"],
  bilibili: ["video", "16:9", "视频投稿"], x: ["timeline", "16:9", "帖子"],
  threads: ["timeline", "4:5", "帖子"], weibo: ["timeline", "4:5", "微博"],
  wechat: ["timeline", "1:1", "朋友圈"],
};
function formatFor(platform: string, draft: Draft): [Surface, string, string] {
  if (platform === "instagram" && isVideo(draft.files[0])) return ["reel", "9:16", "Reels"];
  return formats[platform] ?? ["feed", "4:5", "信息流"];
}
const week = ["日", "一", "二", "三", "四", "五", "六"];
const dateTimeLabel = (t: number | null | undefined) => {
  if (!t) return "时间待定";
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${week[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
type IconName = "plus" | "close" | "chevronUp" | "chevronDown" | "chevronLeft" | "chevronRight" | "check" | "spark" | "heart" | "comment" | "share" | "save" | "more" | "grid" | "list" | "panel" | "scope" | "edit" | "expand" | "send" | "forward";
function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const content = name === "plus" ? <path d="M10 4v12M4 10h12" />
    : name === "close" ? <path d="m5 5 10 10M15 5 5 15" />
    : name === "chevronUp" ? <path d="m5 12.5 5-5 5 5" />
    : name === "chevronDown" ? <path d="m5 7.5 5 5 5-5" />
    : name === "chevronLeft" ? <path d="m12.5 5-5 5 5 5" />
    : name === "chevronRight" ? <path d="m7.5 5 5 5-5 5" />
    : name === "check" ? <path d="m4.5 10 3.4 3.4L15.5 6" />
    : name === "heart" ? <path d="M10 17.2S3 13.3 3 8.4A3.4 3.4 0 0 1 10 7a3.4 3.4 0 0 1 7 1.4c0 4.9-7 8.8-7 8.8Z" />
    : name === "comment" ? <path d="M16.8 10a6.8 6.8 0 0 1-9.9 6l-3.3 1.2.9-3A6.8 6.8 0 1 1 16.8 10Z" />
    : name === "share" ? <path d="M18 2 2 8l7 3 3 7 6-16ZM9 11l9-9"/>
    : name === "forward" ? <path d="M2 16q0-10 9-10V2l7 7-7 7v-4q-6 0-9 4Z"/>
    : name === "save" ? <path d="M4 2h12v16l-6-4-6 4Z"/>
    : name === "grid" ? <path d="M2 2h6v6H2zM12 2h6v6h-6zM2 12h6v6H2zM12 12h6v6h-6z"/>
    : name === "list" ? <path d="M7 4h11M7 10h11M7 16h11M2 4h1M2 10h1M2 16h1"/>
    : name === "panel" ? <path d="M2 3h16v14H2zM8 3v14"/>
    : name === "scope" ? <path d="M2 6h3m4 0h9M2 14h9m4 0h3M5 4h4v4H5zM11 12h4v4h-4z"/>
    : name === "edit" ? <path d="m3 13 11-11 4 4-11 11-5 1zM11 5l4 4"/>
    : name === "expand" ? <path d="M2 8V2h6m4 0h6v6m0 4v6h-6m-4 0H2v-6"/>
    : name === "send" ? <path d="M18 2 2 8l7 3 3 7 6-16ZM9 11l9-9"/>
    : name === "more" ? <><circle cx="5" cy="10" r=".8" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r=".8" fill="currentColor" stroke="none"/><circle cx="15" cy="10" r=".8" fill="currentColor" stroke="none"/></>
    : <path d="m10 2 1.5 6.5L18 10l-6.5 1.5L10 18l-1.5-6.5L2 10l6.5-1.5z" />;
  return <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{content}</svg>;
}
const groupKey = (a: SpaceAccount) => a.personaId === "dev" ? "dev:" + a.id : a.personaId?.trim() || "";
const groupTitle = (a: SpaceAccount) => a.personaName?.trim() || "未命名人设";
const draftFor = (state: GroupState, id: string) => state.drafts[id] || emptyDraft();
function createGroupState(accounts: SpaceAccount[], old?: Partial<GroupState>): GroupState {
  const source = old?.source || emptyDraft();
  const drafts = { ...(old?.drafts || {}) };
  for (const account of accounts) if (!drafts[account.id]) drafts[account.id] = old?.adapted?adaptDraft(source,account.platform):{ ...source, files: [...source.files] };
  return { origin:old?.origin, adapted:old?.adapted, source, drafts, customized: { ...(old?.customized || {}) }, selected: old?.selected || [], time: old?.time || "", timed: !!old?.timed, jobs: old?.jobs || [] };
}
function RegionTag({ region }: { region: "cn" | "gl" }) { return <span className={`bc-region ${region}`}>{region === "gl" ? "海外" : "国内"}</span>; }
function PlatformMark({account:a}:{account:SpaceAccount}) {
  return a.platformIcon ? <img width="28" height="28" src={a.platformIcon} alt={a.platformName} title={a.platformName}/> : <span className="bc-mark">{a.platformName.slice(0,1)}</span>;
}
const mediaPreviewCache = new Map<string, Promise<string>>();
function previewMedia(file:string, publish:Publisher) {
  const cached=mediaPreviewCache.get(file);
  if(cached)return cached;
  const pending=publish.preview?.(file) ?? Promise.resolve("");
  if(mediaPreviewCache.size>=18) mediaPreviewCache.delete(mediaPreviewCache.keys().next().value!);
  pending.catch(()=>mediaPreviewCache.delete(file));
  mediaPreviewCache.set(file,pending);
  return pending;
}
function MediaThumb({file,publish,lazy=false,controls=false,onDuration}:{file:string;publish:Publisher;lazy?:boolean;controls?:boolean;onDuration?:(duration:number)=>void}){
  const [src,set]=useState<string | null>(null);
  const [visible,setVisible]=useState(!lazy);
  const anchor=useRef<HTMLSpanElement>(null);
  useEffect(()=>{
    if(!lazy || visible || !anchor.current || !("IntersectionObserver" in window)) { if(lazy && !visible && !("IntersectionObserver" in window)) setVisible(true); return; }
    const observer=new IntersectionObserver(entries=>{ if(entries.some(entry=>entry.isIntersecting)){ setVisible(true); observer.disconnect(); } });
    observer.observe(anchor.current);
    return ()=>observer.disconnect();
  },[lazy,visible]);
  useEffect(()=>{
    if(!visible)return;
    let active=true;
    previewMedia(file,publish).then(v=>{if(active)set(v)}).catch(()=>{if(active)set("")});
    return ()=>{active=false}
  },[file,publish,visible]);
  const name=file.split(/[\\/]/).pop();
  if(!visible || src === null) return <span ref={anchor} className="bc-media-loading" aria-label={name}/>;
  if(!src) return <span className="bc-media-error" title={name}>无法预览</span>;
  return isVideo(file)
    ? <video className="bc-thumb" src={src} controls={controls} muted={!controls} preload="metadata" title={name}
        onLoadedMetadata={e=>{if(Number.isFinite(e.currentTarget.duration)) onDuration?.(e.currentTarget.duration)}} onError={()=>set("")}/>
    : <img className="bc-thumb" alt={name} title={name} src={src} loading="lazy" onError={()=>set("")}/>;
}
type GrowingTextareaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & { value: string; onChange: (value: string) => void };
function GrowingTextarea({ value, onChange, rows = 5, ...props }: GrowingTextareaProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const resize = () => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight + element.offsetHeight - element.clientHeight}px`;
  };
  useEffect(resize, [value]);
  useEffect(()=>{
    const element=ref.current;
    if(!element) return;
    let width=element.clientWidth;
    let frame=0;
    const observer=new ResizeObserver(()=>{
      if(width===element.clientWidth) return;
      width=element.clientWidth;
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(resize);
    });
    observer.observe(element);
    return ()=>{observer.disconnect();cancelAnimationFrame(frame)};
  },[]);
  return <textarea {...props} ref={ref} rows={rows} value={value} onChange={(event) => { onChange(event.target.value); requestAnimationFrame(resize); }} />;
}
function DraftPreview({ account, draft, publish, expanded = false }: { account: SpaceAccount; draft: Draft; publish: Publisher; expanded?: boolean }) {
  const [surface, ratio] = formatFor(account.platform, draft);
  const files = postFiles(draft);
  const [index, setIndex] = useState(0);
  const [duration, setDuration] = useState(0);
  const file = files[index] || files[0];
  useEffect(()=>setIndex(0), [draft.cover, draft.files.join("\n")]);
  useEffect(()=>setDuration(0), [file]);
  const handle = account.handle.replace(/^@/,"");
  const avatar = <span className="bc-avatar">{account.avatar ? <img src={account.avatar} alt=""/> : handle.slice(0,1).toUpperCase()}</span>;
  const user = <div className="bc-native">{avatar}<strong>{handle}</strong><Icon name="more"/></div>;
  const body = expanded ? draft.body : draft.body.replace(/\n+/g,"\n");
  const caption = (withTitle:boolean) => <div className="bc-caption">{withTitle && draft.title && <strong>{draft.title}</strong>}{body}{draft.tags && <span> {draft.tags}</span>}</div>;
  const copy = caption(true);
  const actions = <div className="bc-interactions" aria-hidden="true"><Icon name="heart"/><Icon name="comment"/><Icon name="share"/><Icon name="save"/></div>;
  const media = file && <div className="bc-visual" style={{aspectRatio:surface==="reel" || (!expanded && surface==="timeline") ? undefined : ratio.replace(":","/")}}>
    <MediaThumb key={file} file={file} publish={publish} controls={expanded} onDuration={setDuration}/>
    {files.length > 1 && <>
      <span className="bc-counter">{index+1} / {files.length}</span>
      <button className="bc-prev" aria-label="上一张素材" onClick={()=>setIndex((index+files.length-1)%files.length)}><Icon name="chevronLeft"/></button>
      <button className="bc-next" aria-label="下一张素材" onClick={()=>setIndex((index+1)%files.length)}><Icon name="chevronRight"/></button>
    </>}
    {!expanded && !!duration && surface !== "reel" && <span className="bc-duration">{durationLabel(duration)}</span>}
  </div>;
  const english = ["tiktok","instagram"].includes(account.platform);
  const reel = <>{media}
    <div className="bc-follow">{english ? "Following" : "关注"}<b>{english ? "For You" : "推荐"}</b></div>
    <div className="bc-rail" aria-hidden="true">{avatar}<Icon name="heart"/><Icon name="comment"/><Icon name="save"/><Icon name="forward"/></div>
    <div className="bc-reel-copy"><strong>@{handle}</strong>{!expanded && copy}<div>♫　{english ? "original sound" : "原声"} · {handle}</div></div>
  </>;
  const video = <>
    <div className="bc-native"><i className={account.platform}/>{account.platformName}<Icon name="more"/></div>
    {media}<div className="bc-byline">{avatar}<div><strong>{draft.title || (!expanded && draft.body)}</strong><span>{handle}</span></div></div>
  </>;
  const note = <>{media}<strong className="bc-note-title">{draft.title || (!expanded && draft.body)}</strong>
    <div className="bc-native">{avatar}<span>{handle}</span><Icon name="heart"/></div></>;
  return <div className={"bc-preview-card " + (expanded ? "is-expanded" : "")}>
    <div className={"bc-post bc-" + surface + (!file ? " bc-text" : isVideo(file) ? " has-video" : "")}>
      {!file ? <>{user}{copy}{actions}</> :
        surface==="reel" ? reel : surface==="video" ? video : surface==="note" ? note :
        surface==="timeline" ? <>{user}{copy}{media}{actions}</> : <>{user}{media}{actions}{copy}</>}
    </div>
    {expanded && file && ["note","video","reel"].includes(surface) && caption(surface==="reel")}
  </div>;
}

function postFiles(draft: Draft) {
  return draft.cover && draft.files.includes(draft.cover) ? [draft.cover,...draft.files.filter(file=>file!==draft.cover)] : [...draft.files];
}
function DeliveryRow({ job, publish }: { job: Delivery; publish: Publisher }) {
  const [status, setStatus] = useState<Awaited<ReturnType<Publisher["status"]>>>();
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false; let timer: number | undefined;
    const update = async () => {
      try {
        const next = await publish.status(job);
        if (cancelled) return;
        setStatus(next); setError("");
        if (!["done", "failed", "stopped"].includes(next.state)) timer = window.setTimeout(update, 2500);
      } catch (e) { if (!cancelled) setError(String(e)); }
    };
    void update();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [job, publish]);
  return <div className="bc-log-row"><div><b>{job.label}</b><small className={status?.state === "failed" ? "error" : ""}>{error || (status?.detail?.startsWith("已核实公开") ? status.detail : status ? labels[status.state] : "读取状态中…")}</small></div><button className="btn sm" onClick={() => publish.openThread(job.threadId)}>查看对话</button></div>;
}
function MediaGallery({draft, publish, onChange, pick}: {
  draft: Draft; publish: Publisher; onChange:(patch:Partial<Draft>)=>void; pick:()=>void;
}) {
  const {files,cover} = draft;
  const [active,setActive] = useState(cover || files[0]);
  useEffect(()=>setActive(cover || files[0]),[cover]);
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<number | null>(null);
  const index = Math.max(0,files.indexOf(active));
  const file = files[index];
  const [zoom,setZoom] = useState(false);
  const stage=useRef<HTMLDivElement>(null);
  const move = (by:number)=>setActive(files[(index+by+files.length)%files.length]);
  const reorder = (to:number)=>{
    if(drag.current===null || drag.current===to) return;
    const next = [...files];
    next.splice(to,0,...next.splice(drag.current,1));
    drag.current = null;
    onChange({files:next,cover:cover || files[0]});
  };
  if (!file) return <button className="bc-add" onClick={pick}><Icon name="plus"/>添加图片或视频</button>;
  const nav = files.length>1 && <>
    <button type="button" className="bc-prev" aria-label="上一份素材" onClick={()=>move(-1)}><Icon name="chevronLeft"/></button>
    <button type="button" className="bc-next" aria-label="下一份素材" onClick={()=>move(1)}><Icon name="chevronRight"/></button>
  </>;
  const mark = files.length>1 && <button className="bc-link" disabled={file===(cover||files[0])} onClick={()=>onChange({cover:file})}>
    {file===(cover||files[0]) ? "封面" : "设为封面"}</button>;
  return <div className="bc-gallery">
    <div className="bc-stage" ref={stage}>
      <MediaThumb key={file} file={file} publish={publish} controls/>
      <button className="bc-zoom" aria-label="放大素材" onClick={()=>{stage.current?.querySelector("video")?.pause();setZoom(true);dialog.current?.showModal()}}><Icon name="expand"/></button>
      {nav}
    </div>
    {files.length>1 && <div className="bc-strip">{files.map((item,i)=>
      <button key={item} draggable title={"拖动排序 · "+item.split(/[\\/]/).pop()} aria-label={"查看第 "+(i+1)+" 份素材"} aria-pressed={file===item}
        onClick={()=>setActive(item)} onDragStart={()=>{drag.current=i}} onDragEnd={()=>{drag.current=null}}
        onDragOver={e=>e.preventDefault()} onDrop={()=>reorder(i)}>
        <MediaThumb file={item} publish={publish} lazy/>{item===(cover||files[0]) && <span>封面</span>}
      </button>)}</div>}
    <div className="bc-tools">{mark}<span className="sp"/><button className="bc-link" onClick={pick}>重新选择</button>
      <button className="bc-link" onClick={()=>{
        const rest=files.filter(f=>f!==file);
        onChange({files:rest,cover:cover && rest.includes(cover)?cover:rest[0]});
      }}>移除</button></div>
    <dialog className="bc-dialog bc-lightbox" ref={dialog} onClose={()=>setZoom(false)}
      onKeyDown={e=>{if(e.key==="ArrowLeft")move(-1);if(e.key==="ArrowRight")move(1)}}>
      <div className="bc-dialog-top"><b>素材 · {index+1} / {files.length}</b>{mark}<span className="sp"/>
        <button className="icon" aria-label="关闭素材" onClick={()=>dialog.current?.close()}><Icon name="close"/></button></div>
      <div className="bc-stage">{zoom && <MediaThumb key={file} file={file} publish={publish} controls/>}{nav}</div>
    </dialog>
  </div>;
}

export default function Broadcast({ accounts = [], publish, toast, adapt, tab, insights, navigation }: SpaceProps) {
  const activeAccounts = useMemo(() => accounts.filter(a=>groupKey(a) && a.personaName?.trim()), [accounts]);
  const rangeSections = useMemo(()=>{
    const groups = new Map<string, {id:string; name:string; accounts:SpaceAccount[]}>();
    for (const account of activeAccounts) {
      const id = groupKey(account);
      if(!groups.has(id)) groups.set(id,{id,name:groupTitle(account),accounts:[]});
      groups.get(id)!.accounts.push(account);
    }
    return [...groups.values()];
  }, [activeAccounts]);
  const requested=tab?.startsWith("seed:")?tab.slice(5):"";
  const approved=adapt?.approved??[];
  const initial=adapt?.chatDraft||approved.find(x=>x.id===requested);
  const entryId=initial?.accountId ?? (tab?.startsWith("account:") ? tab.slice(8) : "");
  const entryAccount=activeAccounts.find(a=>a.id===entryId);
  // Draft storage is independent of the selection in the scope dialog.
  const activeGroupId=entryAccount ? groupKey(entryAccount) : "__all__";
  const [sourceOpen,setSourceOpen]=useState(true);
  const [listView,setListView]=useState(false);
  const [previewAfterScope,setPreviewAfterScope]=useState(false);
  const [pendingIds,setPendingIds]=useState<string[]>([]);
  const [metadata,setMetadata]=useState({file:"",duration:0});
  const [sourceId,choose]=useState(requested);
  const selectedSource=approved.find(x=>x.id===sourceId);
  const [workspace,switchTo]=useState("");
  const key=workspace||activeGroupId;
  const [groupStates, setGroupStates] = useState<Groups>(() => {
    try { return readSaved(); } catch { return {}; }
  });
  const savedGroups = useRef(groupStates);
  const pendingSave = useRef(Promise.resolve());
  const [editing, setEditing] = useState<SpaceAccount | null>(null);
  const [stage, setStage] = useState<"compose"|"log"|"drafts">(tab==="log"?"log":tab==="drafts"?"drafts":"compose");
  const [expandedAccount, setExpandedAccount] = useState<SpaceAccount | null>(null);
  const [previewRegion, setPreviewRegion] = useState<"all"|"gl"|"cn"|"need">("all");
  const scopeDialog = useRef<HTMLDialogElement>(null);
  const previewDialog = useRef<HTMLDialogElement>(null);
  useEffect(()=>{ if(tab==="log" || tab==="compose" || tab==="drafts") setStage(tab); },[tab]);
  useEffect(() => {
    if (expandedAccount && !previewDialog.current?.open) previewDialog.current?.showModal();
  }, [expandedAccount]);
  const [draftEdit, setDraftEdit] = useState<Draft>(emptyDraft());
  const [confirmIds, setConfirmIds] = useState<string[]>([]);
  const [checks, setChecks] = useState<Record<string, CheckEntry>>({});
  const [reviewAck, setReviewAck] = useState<Record<string, boolean>>({});
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [storageError, setStorageError] = useState(false);
  const unsaved = useRef(false);
  const requestSeq = useRef(0);
  const confirm = useRef<HTMLDialogElement>(null);
  const editorDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!activeAccounts.length) return;
    setGroupStates(prev => {
      const saved = prev[key];
      if (saved && activeAccounts.every(a=>saved.drafts[a.id])) return prev;
      const defaults = !workspace && entryAccount && !entryAccount.blocked ? [entryAccount.id] : [];
      return { ...prev, [key]: createGroupState(activeAccounts, saved || {selected:defaults}) };
    });
  }, [key, activeAccounts, entryAccount, workspace]);
  const state = groupStates[key] || createGroupState(activeAccounts);
  const accountLink = (account: SpaceAccount) => <button type="button" className="account-link bc-account-link" onClick={(e) => { e.stopPropagation(); navigation?.account(account.id); }}>{account.handle}</button>;
  const openExpanded = (account: SpaceAccount) => setExpandedAccount(account);
  const updateState = (patch: Partial<GroupState>) => setGroupStates((prev) => ({ ...prev, [key]: { ...createGroupState(activeAccounts, prev[key]), ...patch } }));
  useEffect(() => {
    let active = true;
    pendingSave.current = pendingSave.current.then(async () => {
      const conflict = await saveChanges(savedGroups.current, groupStates);
      savedGroups.current = groupStates;
      unsaved.current = false;
      if (!active) return;
      setStorageError(false);
      if (conflict) toast("另一窗口的版本已单独保存在草稿箱");
    }).catch(() => {
      unsaved.current = true;
      if (active) setStorageError(true);
    });
    return () => { active = false; };
  }, [groupStates]);
  useEffect(() => {
    if (storageError) return;
    const refresh = () => {
      try {
        const latest = { ...readSaved() };
        // Keep the editor and any open confirmation bound to the same draft.
        const current = savedGroups.current;
        if (stage === "compose" && current[key]) latest[key] = current[key];
        savedGroups.current = latest;
        setGroupStates(latest);
      } catch { setStorageError(true); }
    };
    let active = true;
    const reload = () => {
      const pending = pendingSave.current;
      void pending.then(() => { if (active && !unsaved.current && pending === pendingSave.current) refresh(); });
    };
    const changed = (event: StorageEvent) => { if (event.key === historyKey) reload(); };
    if (stage !== "compose") reload();
    window.addEventListener("storage", changed);
    window.addEventListener("loop-drafts", reload);
    return () => { active = false; window.removeEventListener("storage", changed); window.removeEventListener("loop-drafts",reload); };
  }, [key, stage, storageError]);
  useEffect(() => {
    requestSeq.current++;
    setChecks({});
    setReviewAck({});
    setChecking(false);
  }, [key]);
  // The publish range is explicit, so multiple accounts on the same platform are valid targets.
  // Only the account's own availability can disable it.
  const blockedReason = (account: SpaceAccount) => account.blocked || "";
  const available = activeAccounts.filter((a) => !blockedReason(a));
  const selected = state.selected.filter((id) => available.some((a) => a.id === id));
  const selectedAccounts = activeAccounts.filter(a=>selected.includes(a.id));
  const source = state.source;
  const filled = !!(source.title.trim() || source.body.trim() || source.files.length);
  const shown = filled && selected.length ? selectedAccounts : activeAccounts;
  const needsCheck = (a:SpaceAccount) => !!blockedReason(a) || !!checks[a.id]?.report.rows.some(r=>r.blocked.length || r.review.length);
  const filters = [
    ["all","全部",shown], ["gl","海外",shown.filter(a=>a.region==="gl")],
    ["cn","国内",shown.filter(a=>a.region==="cn")], ["need","待检查",shown.filter(needsCheck)]
  ] as const;
  const previewShown = filters.find(([id])=>id===previewRegion)![2];
  const plannedAt = state.timed ? new Date(state.time).getTime() : null;
  const timeLabel = plannedAt ? dateTimeLabel(plannedAt) + "（本机时间）" : "确认后尽快执行";
  const validateTime = () => {
    if (state.timed && (!plannedAt || plannedAt<=Date.now())) {
      setError("请选择未来的发布时间"); return false;
    }
    return true;
  };
  const targetAccounts = confirmIds.map((id) => activeAccounts.find((a) => a.id === id)).filter(Boolean) as SpaceAccount[];
  const saveDraft = (id: string, patch: Partial<Draft>) => updateState({ drafts: { ...state.drafts, [id]: { ...draftFor(state, id), ...patch, files: patch.files ? [...patch.files] : [...draftFor(state, id).files] } }, customized: { ...state.customized, [id]: true } });
  const saveSource = (patch: Partial<Draft>) => {
    const source = { ...state.source, ...patch, files: patch.files ? [...patch.files] : [...state.source.files] };
    const drafts=Object.fromEntries(activeAccounts.map(a=>[a.id,state.customized[a.id]?draftFor(state,a.id):state.adapted?adaptDraft(source,a.platform):{...source,files:[...source.files]}]));
    updateState({ source, drafts }); setReviewAck({}); setChecks({});
  };
  const incoming=adapt?.chatDraft;
  const initialImport=useRef(false);
  useEffect(()=>{
    if(initialImport.current || (!incoming && !requested) || !activeAccounts.length)return;
    initialImport.current=true;
    if(incoming){
      if(!activeAccounts.some(a=>a.id===incoming.accountId)){setError("原稿所属账号不可用，请重新核对");return}
      const slot=activeGroupId+"@chat:"+incoming.id;
      const source={title:incoming.title,body:incoming.body,files:incoming.files,tags:incoming.tags ?? ""};
      setGroupStates(prev=>({...prev,[slot]:createGroupState(activeAccounts,{source,origin:incoming.origin,adapted:false,selected:available.filter(a=>groupKey(a)===activeGroupId).map(a=>a.id)})}));
      switchTo(slot); setPreviewRegion("all"); setStage("compose");
    }else if(selectedSource)void importApproved();
    else setError("审核稿已变更，请重新选择");
  },[requested,incoming,activeGroupId,activeAccounts,selectedSource]);
  const importApproved=async()=>{
    if(!adapt||!selectedSource)return;
    const account=activeAccounts.find(a=>a.id===selectedSource.accountId);
    if(!account){setError("原稿账号不可用，请核对账号归属");return}
    try{
      const {revision,...source}=await adapt.load(selectedSource.id);
      const origin=selectedSource.id+":"+revision, slot=activeGroupId+"@"+origin;
      const drafts=Object.fromEntries(activeAccounts.map(a=>[a.id,adaptDraft(source,a.platform)]));
      setGroupStates(prev=>({...prev,[slot]:prev[slot]||createGroupState(activeAccounts,{source,drafts,origin,adapted:true,selected:available.filter(a=>groupKey(a)===groupKey(account)).map(a=>a.id)})}));
      setError("");switchTo(slot);setPreviewRegion("all");setStage("compose");setChecks({});setReviewAck({});
    }catch(e){setError(String(e))}
  };
  const applyVariants=()=>{
    if (!filled) return;
    const drafts=Object.fromEntries(activeAccounts.map(a=>[a.id,state.customized[a.id]?draftFor(state,a.id):adaptDraft(state.source,a.platform)]));
    setError(""); setPreviewRegion("all"); setStage("compose"); setListView(false);
    updateState({drafts,adapted:true});setChecks({});setReviewAck({});
    setSourceOpen(false);
  };
  const openEdit = (account: SpaceAccount) => { setEditing(account); setDraftEdit({ ...draftFor(state, account.id), files: [...draftFor(state, account.id).files] }); requestAnimationFrame(() => editorDialog.current?.showModal()); };
  const saveEdit = () => { if (!editing) return; saveDraft(editing.id, { ...draftEdit, files: [...draftEdit.files] }); editorDialog.current?.close(); setEditing(null); setChecks({}); toast("已保存微调"); };
  const pickMedia = async (editingCopy = false) => {
    try {
      const files = await publish?.pickMedia();
      if (!files?.length) return;
      if (files.length > 9 || (files.length > 1 && files.some(isVideo))) throw new Error("请选择最多 9 张图片，或 1 个视频");
      const previous = editingCopy ? draftEdit.cover : source.cover;
      const patch = {files, cover: previous && files.includes(previous) ? previous : files[0]};
      if (editingCopy) setDraftEdit(prev=>({...prev,...patch}));
      else saveSource(patch);
      setChecks({}); setError("");
    } catch (e) { setError(String(e)); }
  };
  const makePost = (account: SpaceAccount): Post => { const draft = draftFor(state, account.id); const files = postFiles(draft); return { accountIds: [account.id], title: draft.title.trim(), body: [draft.body.trim(), draft.tags.trim()].filter(Boolean).join("\n\n"), files }; };
  const runChecks = async (ids: string[]) => {
    if (!publish || !ids.length || busy) return;
    const requestId = ++requestSeq.current;
    setChecking(true); setError(""); setChecks({}); setReviewAck({});
    try {
      const pairs = await Promise.all(ids.map(async (id) => { const account = activeAccounts.find((a) => a.id === id); if (!account) throw new Error("账号已移除，请重新选择"); const post = makePost(account); if (blockedReason(account)) return [id, { post, report: { fingerprint: "blocked", rows: [{ accountId: id, handle: account.handle, platform: account.platform, blocked: [blockedReason(account)], review: [] }] } }] as const; return [id, { post, report: await publish.check(post) }] as const; }));
      if (requestId === requestSeq.current) setChecks(Object.fromEntries(pairs));
    } catch (e) { if (requestId === requestSeq.current) setError(String(e)); }
    finally { if (requestId === requestSeq.current) setChecking(false); }
  };
  const openConfirm = () => { if (!validateTime()) return; const ids = selected.filter((id) => available.some((a) => a.id === id)); setConfirmIds(ids); setChecks({}); setReviewAck({}); requestSeq.current++; confirm.current?.showModal(); void runChecks(ids); };
  const submit = async () => {
    if (!publish || confirmIds.length !== targetAccounts.length || !targetAccounts.length || checking || busy || !confirm.current?.open) return;
    const entries = targetAccounts.map((a) => ({ account: a, entry: checks[a.id] })).filter((x): x is { account: SpaceAccount; entry: CheckEntry } => !!x.entry);
    if (entries.length !== targetAccounts.length || !canAuthorizeBatch(entries.map(({ account, entry }) => ({ accountId: account.id, report: entry.report })), reviewAck) || entries.some(({ account }) => blockedReason(account))) return;
    setBusy(true); setError(""); const created: Delivery[] = []; const failures: string[] = [];
    try {
      const owner=approved.find(w=>state.origin===w.id+":"+w.revision)?.accountId;
      // An imported original becomes queued when its owner is submitted, so enqueue it last.
      entries.sort((a,b)=>Number(a.account.id===owner)-Number(b.account.id===owner));
      if (state.timed) {
        if (!validateTime() || !plannedAt) return;
        await publish.schedule(entries.map(({entry})=>({post:entry.post,fingerprint:entry.report.fingerprint})),plannedAt,state.origin);
        updateState({selected:[],time:"",timed:false});
        toast("已排期 · "+timeLabel);
        confirm.current?.close(); setStage("log");
        return;
      }
      for (const { account, entry } of entries) {
        const duplicate = state.jobs.some((job) => job.accountId === account.id && job.fingerprint === entry.report.fingerprint);
        if (duplicate) { failures.push(`${accountLabel(account)} 已提交过相同版本`); continue; }
        try { const receipts = await publish.submit(entry.post, entry.report.fingerprint,state.origin); created.push(...receipts.map((receipt) => ({ ...receipt, label: accountLabel(account), submittedAt: Date.now(), fingerprint: entry.report.fingerprint }))); }
        catch (e) { failures.push(`${accountLabel(account)}：${String(e)}`); }
      }
      if (created.length) updateState({ jobs: [...created, ...state.jobs].slice(0, 50) });
      if (failures.length) setError(`部分账号未提交：${failures.join("；")}`); else toast("已为各账号创建独立手机任务；公开状态仍需回收证据验证");
      if (!failures.length) { updateState({ selected: [] }); confirm.current?.close(); setStage("log"); }
    } catch(e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  if (!publish) return <p className="page">此版本缺少发帖能力，请更新 Loop。</p>;
  const activity=Object.values(groupStates).flatMap(group=>group.jobs||[]).filter(job=>activeAccounts.some(a=>a.id===job.accountId));
  const log=Array.from(new Map([...activity,...(publish.receipts||[])].filter(job=>activeAccounts.some(a=>a.id===job.accountId)).map(j=>[j.taskId,j])).values()).sort((a,b)=>b.submittedAt-a.submittedAt);
  const personas = rangeSections.filter(s=>s.accounts.some(a=>selected.includes(a.id)));
  const groupName = !personas.length ? "选择人设" : personas.length===1 ? personas[0].name : personas.length+" 个人设";
  const scheduled = publish.scheduled;
  const openScope = () => {setPreviewAfterScope(false); setPendingIds(selected);scopeDialog.current?.showModal()};
  const applyScope = () => {
    updateState({selected:available.filter(a=>pendingIds.includes(a.id)).map(a=>a.id)});
    setPreviewRegion("all"); setChecks({}); setReviewAck({}); setError("");
    scopeDialog.current?.close();
    if (previewAfterScope && pendingIds.length) applyVariants();
  };
  const confirmedPersonas = new Set(targetAccounts.map(groupKey)).size;
  const readyToSubmit = targetAccounts.length > 0 && targetAccounts.length === confirmIds.length &&
    targetAccounts.length === Object.keys(checks).length && targetAccounts.every(a=>
      !blockedReason(a) && checks[a.id] && canAuthorizeReport(checks[a.id].report,a.id,reviewAck));
  const compose = stage==="compose";
  const cover = source.cover || source.files[0];
  const mediaInfo = isVideo(cover) ? "视频" + (metadata.file===cover ? " · "+durationLabel(metadata.duration) : "") :
    source.files.length ? source.files.length+" 张图片" : source.body.trim() ? "文字" : "";
  const canSubmit = selected.length>0 && selected.length===state.selected.length && !!source.body.trim();
  return <div className="bc-space" data-chat-context data-chat-context-key={"broadcast:"+key}
    data-chat-context-title={state.source.title || "分发原稿"}
    data-chat-context-evidence={[state.source.title, state.source.body, state.source.tags, state.source.files.map(file=>file.split(/[\\/]/).pop()).join("、")].filter(Boolean).join("\n")}>
    {storageError && <p role="alert" className="bc-error">草稿读写失败，修改尚未保存。
      <button className="btn sm" onClick={() => setGroupStates(current => ({ ...current }))}>重试保存</button>
    </p>}
    <header className="bc-header">
      <div className="bc-lead">
        {compose && <div className="bc-lead-thumb">{cover ?
          <MediaThumb key={cover} file={cover} publish={publish} onDuration={duration=>setMetadata({file:cover,duration})}/> : <Icon name="edit" size={21}/>}</div>}
        <div>
          <h1>{compose ? source.title.trim() || (filled ? "未命名原稿" : "准备帖子") : stage==="log" ? "发布记录" : "草稿箱"}</h1>
          {compose && <div className="bc-meta">
            {mediaInfo && <span>{mediaInfo}</span>}
            <span>{new Set(shown.map(a=>a.platform)).size} 个平台</span>
            <button className="bc-link" aria-expanded={sourceOpen} onClick={()=>setSourceOpen(!sourceOpen)}>
              <Icon name="panel" size={14}/>{sourceOpen?"收起原稿":"展开原稿"}
            </button>
          </div>}
        </div>
      </div>
      <div className="bc-actions">
        <button className="bc-link" onClick={()=>{setStage(stage==="log"?"compose":"log");setError("")}}>{stage==="log"?"返回分发":"发布记录"+(scheduled.length?" · "+scheduled.length:"")}</button>
        <button className="bc-link" onClick={()=>{setStage(stage==="drafts"?"compose":"drafts");setError("")}}>{stage==="drafts"?"返回分发":"草稿箱"}</button>
        {compose && <>
          <button className="btn bc-personas" onClick={openScope}>{personas.length===1 && <span className="bc-avatar">{groupName.slice(0,1)}</span>}{groupName}<Icon name="chevronDown" size={14}/></button>
          <select aria-label="发布时间" value={state.timed?"timed":"now"} onChange={e=>{updateState({timed:e.target.value==="timed"}); setError("")}}>
            <option value="now">尽快发布</option><option value="timed">定时发布</option>
          </select>
          {state.timed && <input type="datetime-local" aria-label="定时发布时间" value={state.time} onChange={e=>{updateState({time:e.target.value});setError("")}}/>}
          <button className="btn primary" disabled={!canSubmit} onClick={openConfirm}><Icon name="send"/>检查并发布 · {selected.length}</button>
        </>}
      </div>
    </header>
    {error && <p role="alert" className="bc-error">{error}</p>}
    {compose && <>
      <div className="bc-toolbar">
        <div className="bc-tabs" aria-label="平台预览筛选">
          {filters.map(([id,label,items])=><button key={id} aria-pressed={previewRegion===id} onClick={()=>setPreviewRegion(id)}>
            {(id==="gl" || id==="cn") && <i className={id}/>}{label}<span>{items.length}</span>
          </button>)}
        </div>
        <div className="bc-tools">
          <button className="bc-link" onClick={openScope}><Icon name="scope" size={15}/>发布范围 · {selected.length}</button>
          <div className="bc-switch">
            <button aria-label="网格视图" aria-pressed={!listView} onClick={()=>setListView(false)}><Icon name="grid"/></button>
            <button aria-label="列表视图" aria-pressed={listView} onClick={()=>setListView(true)}><Icon name="list"/></button>
          </div>
          <button className="btn bc-preview-button" disabled={!activeAccounts.length || !filled} onClick={()=>{if(selected.length && selected.length===state.selected.length) applyVariants(); else {openScope();setPreviewAfterScope(true)}}}><Icon name="spark" size={15}/>一键预览</button>
        </div>
      </div>
      {selected.length!==state.selected.length && <p role="alert" className="bc-error">账号状态已变更，请重新设置发布范围。</p>}
      <div className="bc-content">
        {sourceOpen && <aside className="bc-original">
          <div className="bc-tools"><Icon name="panel"/><h2>原始内容</h2><span className="sp"/>
            <button className="icon" aria-label="关闭原稿" onClick={()=>setSourceOpen(false)}><Icon name="close"/></button>
          </div>
          {adapt && approved.length>0 && <div className="bc-import">
            <select aria-label="已审核的原稿" value={sourceId} onChange={e=>choose(e.target.value)}>
              <option value="">选择审核稿</option>
              {approved.map(w=><option key={w.id} value={w.id}>{w.title} · 第 {w.revision} 版</option>)}
            </select>
            <button className="btn sm" disabled={!selectedSource || busy} onClick={importApproved}>导入</button>
          </div>}
          <MediaGallery draft={source} publish={publish} onChange={saveSource} pick={()=>void pickMedia()}/>
          <div className="bc-fields">
            <GrowingTextarea rows={1} className="bc-title" aria-label="原稿标题" value={source.title} placeholder="标题" onChange={title=>saveSource({title})}/>
            <GrowingTextarea rows={5} aria-label="原稿正文" value={source.body} placeholder="写下正文…" onChange={body=>saveSource({body})}/>
            <GrowingTextarea rows={1} className="bc-tags" aria-label="原稿话题" value={source.tags} placeholder="#话题" onChange={tags=>saveSource({tags})}/>
          </div>
          {(workspace || filled) && <div className="bc-tools">
            {workspace && <button className="bc-link" onClick={()=>{switchTo("");choose("");setError("")}}>返回当前草稿</button>}
            {!workspace && filled && <button className="bc-link" onClick={()=>{
              if(window.confirm("新建帖子将清空当前原稿和平台版本，已提交的任务不受影响。")){
                updateState(createGroupState(activeAccounts,{jobs:state.jobs}));choose("");setError("");setPreviewRegion("all");
              }
            }}>新建帖子</button>}
          </div>}
        </aside>}
        <section className="bc-wall">
          {!previewShown.length && <div className="bc-empty">{!activeAccounts.length?"暂无可用账号":previewRegion==="need"?"没有待检查的账号":"暂无匹配账号"}</div>}
          <div className={listView || !filled ? "bc-list" : "bc-grid"}>{previewShown.map(account=>{
            const draft = draftFor(state,account.id);
            const [,ratio,type] = formatFor(account.platform,draft);
            const warning = needsCheck(account);
            const compact = listView || !filled;
            return <article key={account.id} className={"bc-card"+(warning?" warning":"")}>
              <div className="bc-card-head">
                <PlatformMark account={account}/>
                <div className="bc-identity"><b>{account.platformName}<RegionTag region={account.region}/></b>{accountLink(account)}</div>
                <span className={"bc-status "+(warning?"blocked":"ready")} title={blockedReason(account)}>
                  <i/>{warning?"待检查":selected.includes(account.id)?"已选":"可用"}
                </span>
              </div>
              {compact ? filled && <button className="bc-summary" onClick={()=>openExpanded(account)}>
                {draft.files[0] && <MediaThumb file={draft.cover||draft.files[0]} publish={publish}/>}
                <span>{draft.title || draft.body}</span>
              </button> : <div className="bc-surface" onClick={e=>{if(!(e.target as Element).closest("button"))openExpanded(account)}}>
                <DraftPreview publish={publish} account={account} draft={draft}/>
              </div>}
              <div className="bc-card-foot">
                {filled && <button className="bc-link" aria-label={"放大预览 "+account.platformName+" "+account.handle} onClick={()=>openExpanded(account)}>
                  {draft.files.length ? ratio+" · "+type : "文字帖"}<Icon name="expand" size={13}/>
                </button>}
                {!filled && <span>{account.personaName}</span>}
                <span className="sp"/>
                {state.customized[account.id] && <button className="bc-link" onClick={()=>{
                  const customized={...state.customized};delete customized[account.id];
                  updateState({customized,drafts:{...state.drafts,[account.id]:adaptDraft(source,account.platform)}});
                  setChecks({});
                }}>恢复</button>}
                {warning ? <button className="bc-link" onClick={openScope}>检查<Icon name="chevronRight" size={14}/></button> :
                  filled ? <button className="bc-link" onClick={()=>openEdit(account)}><Icon name="edit" size={14}/>微调</button> :
                  <label className="bc-quick-target"><input type="checkbox" aria-label={"选择 "+account.handle} checked={selected.includes(account.id)}
                    onChange={e=>updateState({selected:e.target.checked ? [...selected,account.id] : selected.filter(id=>id!==account.id)})}/>发布</label>}
              </div>
            </article>;
          })}</div>
        </section>
      </div>
    </>}
    {stage==="drafts" && <>
      <section className="bc-log">
        {Object.entries(groupStates).filter(([,draft])=>draft.source?.title?.trim() || draft.source?.body?.trim() || draft.source?.tags?.trim() || draft.source?.files?.length).map(([draftKey,draft])=><button className="bc-draft-row" key={draftKey} onClick={()=>{switchTo(draftKey===activeGroupId?"":draftKey);setSourceOpen(true);setPreviewRegion("all");setStage("compose");}}>
          <span><b>{draft.source.title || "未命名原稿"}</b><small>{draft.source.body?.slice(0,70) || draft.source.tags || (draft.source.files?.length ? "只有素材" : "尚未填写正文")}</small></span><span className="sp"/><span>{draft.source.files?.length || 0} 份素材　继续编辑</span>
        </button>)}
        {!Object.values(groupStates).some(draft=>draft.source?.title?.trim() || draft.source?.body?.trim() || draft.source?.tags?.trim() || draft.source?.files?.length) && <div className="bc-empty">暂无草稿</div>}
      </section>
    </>}
    {stage==="log" && <>
      <h2>定时发布 · 全部账号</h2>
      <section className="bc-log">
        {scheduled.map(p=><div key={p.id} className="bc-log-row"><div>
          <b>{(() => { const account = accounts.find(a => a.id === p.accountId); return account ? accountLink(account) : "账号已移除"; })()} · {p.title}</b>
          <small>{dateTimeLabel(p.plannedAt)} · {p.error?"未执行 · "+p.error:"已排期"}</small></div>
          <button className="btn sm" onClick={async()=>{
            if(!window.confirm(p.error?"移除此失败记录？":"取消这条排期？"))return;
            try {await publish.cancelSchedule(p.id)} catch(e){setError(String(e))}
          }}>{p.error?"移除记录":"取消排期"}</button>
        </div>)}
        {!scheduled.length && <div className="bc-empty">暂无待执行的排期</div>}
      </section>
      <div className="bc-tools"><h2>手机任务 · 全部账号</h2>
        {insights && <button className="btn sm" onClick={insights.today}>到今天核实结果 </button>}
      </div>
      <section className="bc-log">{log.length ? log.map(job=><DeliveryRow key={job.taskId} job={job} publish={publish}/>) : <div className="bc-empty">暂无已提交的手机任务</div>}</section>
    </>}
    <dialog ref={previewDialog} className="bc-dialog bc-preview-dialog" onClose={() => setExpandedAccount(null)}>
      <div className="bc-dialog-top"><div><h2>{expandedAccount ? `${expandedAccount.platformName} · 平台成稿` : "平台成稿"}</h2></div><button className="icon" aria-label="关闭预览" onClick={() => previewDialog.current?.close()}><Icon name="close" size={17}/></button></div>
      <div className="bc-dialog-body bc-expanded-preview">{expandedAccount && <DraftPreview expanded publish={publish} account={expandedAccount} draft={draftFor(state, expandedAccount.id)}/>}</div>
      <div className="bc-dialog-foot"><button className="btn" onClick={() => previewDialog.current?.close()}>关闭</button>{expandedAccount && <button className="btn primary" onClick={() => { const account = expandedAccount; previewDialog.current?.close(); openEdit(account); }}>微调</button>}</div>
    </dialog>
    <dialog ref={scopeDialog} className="bc-dialog bc-scope-dialog">
      <div className="bc-dialog-top"><h2>发布范围</h2>
        <button className="icon" aria-label="关闭发布范围" onClick={()=>scopeDialog.current?.close()}><Icon name="close" size={17}/></button>
      </div>
      <div className="bc-dialog-body">
        {rangeSections.map(section=>{
          const ids=section.accounts.filter(a=>!blockedReason(a)).map(a=>a.id);
          const all=ids.length>0 && ids.every(id=>pendingIds.includes(id));
          return <section className="bc-persona-section" key={section.id}>
            <div className="bc-tools">
              <span className="bc-avatar">{section.name.slice(0,1)}</span>
              <b>{section.name}</b>
              {navigation && <button className="bc-link" onClick={()=>navigation.account(section.accounts[0].id,"mem")}>编辑人设</button>}
              <span className="sp"/>
              <button className="bc-link" disabled={!ids.length} onClick={()=>setPendingIds(all ?
                pendingIds.filter(id=>!ids.includes(id)) : [...new Set([...pendingIds,...ids])])}>{all?"取消全选":"全选"}</button>
            </div>
            {section.accounts.map(account=><label key={account.id} className="bc-target-row">
              <input type="checkbox" disabled={!!blockedReason(account)} checked={pendingIds.includes(account.id)}
                onChange={e=>setPendingIds(e.target.checked ? [...pendingIds,account.id] : pendingIds.filter(id=>id!==account.id))}/>
              <PlatformMark account={account}/>
              <b>{account.platformName}</b><span className="grow">{account.handle}</span>
              {blockedReason(account) ? <span className="bc-status blocked">{blockedReason(account)}</span> : <RegionTag region={account.region}/>}
            </label>)}
          </section>;
        })}
        {!rangeSections.length && <div className="bc-empty">暂无账号</div>}
      </div>
      <div className="bc-dialog-foot">
        <button className="bc-link" onClick={()=>setPendingIds(available.map(a=>a.id))}>全选可用账号</button>
        <span className="sp"/>
        <button className="btn" onClick={()=>scopeDialog.current?.close()}>取消</button>
        <button className="btn primary" disabled={previewAfterScope && !pendingIds.length} onClick={applyScope}>{previewAfterScope?"应用并预览":"应用发布范围"} · {pendingIds.length}</button>
      </div>
    </dialog>
    <dialog ref={confirm} className="bc-dialog" onCancel={e=>{ if (busy) e.preventDefault(); }}
      onClose={()=>{ requestSeq.current++; setChecks({}); setReviewAck({}); setChecking(false); }}>
      <div className="bc-dialog-top">
        <h2>确认本次发布</h2>
        <button className="icon" aria-label="关闭确认" disabled={busy} onClick={()=>confirm.current?.close()}><Icon name="close" size={17}/></button>
      </div>
      <div className="bc-dialog-body">
        {checking ? <div className="bc-checking">正在检查手机、应用和账号…<span/></div> : <>
          <div className="bc-confirm-summary">
            <b>{confirmedPersonas} 个人设 · {targetAccounts.length} 个账号</b><span>{timeLabel}</span>
          </div>
          {confirmIds.length !== targetAccounts.length && <div role="alert" className="bc-alert">账号已变更，请重新选择发布范围。</div>}
          {!targetAccounts.length && <div className="bc-alert">请至少选择一个账号。</div>}
          {!error && targetAccounts.some(a=>!checks[a.id]) && <div className="bc-alert">发布范围已变更，请重新检查。</div>}
          {selectedAccounts.map(account=>{
            const {id} = account;
            const included = confirmIds.includes(id);
            const entry = included ? checks[id] : undefined;
            const rows = entry?.report.rows ?? [];
            const blocked = rows.flatMap(row=>row.blocked);
            const reviews = rows.flatMap(row=>row.review);
            const duplicate = entry && state.jobs.some(job=>job.accountId===id && job.fingerprint===entry.report.fingerprint);
            return <section key={id} className="bc-check-row">
              <label className="bc-target-row">
                <input type="checkbox" disabled={busy || !!blockedReason(account)} checked={included} onChange={e=>{
                  requestSeq.current++;
                  setConfirmIds(e.target.checked ? [...confirmIds,id] : confirmIds.filter(item=>item!==id));
                  setChecks({}); setReviewAck({});
                }}/>
                <PlatformMark account={account}/>
                <b>{account.platformName} · {account.handle}</b>
                <span className="sp"/><span>{[...new Set([groupTitle(account),account.phone])].filter(Boolean).join(" · ")}</span>
              </label>
              {duplicate && <small className="warning">相同版本已提交</small>}
              {entry && <>
                {!!entry.post.files.length && <div className="bc-mini">{entry.post.files.map((file,i)=>
                  <MediaThumb key={i} file={file} publish={publish}/>)}</div>}
                <div className="bc-final">{[entry.post.title,entry.post.body].filter(Boolean).join("\n")}</div>
                {blocked.map((reason,i)=><small className="error" key={i}>无法发布 · {reason}</small>)}
                {reviews.map((reason,i)=><small className="warning" key={i}>{reason}</small>)}
                {blocked.length===0 && reviews.length>0 && <label className="bc-review">
                  <input type="checkbox" disabled={busy} checked={!!reviewAck[id]}
                    onChange={e=>setReviewAck({...reviewAck,[id]:e.target.checked})}/>
                  我已核对登录身份和待确认项
                </label>}
                {!reviews.length && canAuthorizeReport(entry.report,id,reviewAck) && <small className="ok">检查通过</small>}
              </>}
            </section>;
          })}
        </>}
        {error && <p role="alert" className="bc-error">{error}</p>}
      </div>
      <div className="bc-dialog-foot">
        <button className="btn" disabled={busy} onClick={()=>confirm.current?.close()}>返回修改</button>
        <button className="btn" disabled={busy || !confirmIds.length || checking} onClick={()=>void runChecks(confirmIds)}>重新检查</button>
        <button className="btn primary" disabled={busy || checking || !readyToSubmit} onClick={()=>void submit()}>
          {busy ? "提交中…" : (state.timed?"确认定时发布":"确认发布")+" · "+targetAccounts.length}
        </button>
      </div>
    </dialog>
    {editing && <dialog ref={editorDialog} className="bc-dialog bc-edit-dialog" onClose={()=>setEditing(null)}>
      <div className="bc-dialog-top">
        <PlatformMark account={editing}/><h2>微调 · {editing.handle}</h2><span className="sp"/>
        <button className="icon" aria-label="关闭微调" onClick={()=>editorDialog.current?.close()}><Icon name="close" size={17}/></button>
      </div>
      <div className="bc-editor-layout">
        <DraftPreview publish={publish} account={editing} draft={draftEdit}/>
        <div className="bc-form">
          <label>标题<GrowingTextarea rows={1} value={draftEdit.title} onChange={title=>setDraftEdit({...draftEdit,title})}/></label>
          <label>正文<GrowingTextarea value={draftEdit.body} onChange={body=>setDraftEdit({...draftEdit,body})}/></label>
          <label>话题<GrowingTextarea rows={1} value={draftEdit.tags} onChange={tags=>setDraftEdit({...draftEdit,tags})} placeholder="#话题"/></label>
          <MediaGallery draft={draftEdit} publish={publish} onChange={patch=>setDraftEdit({...draftEdit,...patch})} pick={()=>void pickMedia(true)}/>
        </div>
      </div>
      <div className="bc-dialog-foot">
        <button className="btn" onClick={()=>editorDialog.current?.close()}>取消</button>
        <button className="btn primary" onClick={saveEdit}>保存微调</button>
      </div>
    </dialog>}
  </div>;
}
