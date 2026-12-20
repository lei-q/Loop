import { useEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from "react";
import type { Post, PostCheck, PostReceipt, SpaceAccount, SpaceProps } from "../sdk";
import { adaptDraft, adaptNote } from "./adapt";
import { canAuthorizeBatch, canAuthorizeReport } from "./guards";
import "./style.css";

type Publisher = NonNullable<SpaceProps["publish"]>;
type Draft = { title: string; body: string; tags: string; files: string[]; cover?: string };
type CheckEntry = { post: Post; report: PostCheck };
type Delivery = PostReceipt & { label: string; submittedAt: number; fingerprint: string };
type GroupState = { origin?:string; adapted?:boolean; source: Draft; drafts: Record<string, Draft>; customized: Record<string, boolean>; selected: string[]; time: string; timed: boolean; jobs: Delivery[] };

const historyKey = "loop.broadcast.v3.groups";
const labels: Record<string, string> = { running: "已提交 · 执行中", asking: "等待回复", need_you: "需要接管", paused: "已暂停", done: "任务完成 · 待验证", failed: "任务失败", stopped: "已停止" };
const emptyDraft = (): Draft => ({ title: "", body: "", tags: "", files: [], cover: "" });
const accountLabel = (a: SpaceAccount) => `${a.platformName} · ${a.handle}（${a.phone}）`;
type PlatformFormat = { label: string; ratio: number; cover: string; content: string; surface: "feed" | "reel"; titleMode: "独立标题" | "标题并入正文" };
const platformFormats: Record<string, PlatformFormat> = {
  xhs: { label: "小红书图文", ratio: 3 / 4, cover: "3:4", content: "3:4", surface: "feed", titleMode: "独立标题" },
  douyin: { label: "抖音短视频", ratio: 9 / 16, cover: "9:16", content: "9:16", surface: "reel", titleMode: "标题并入正文" },
  tiktok: { label: "TikTok 短视频", ratio: 9 / 16, cover: "9:16", content: "9:16", surface: "reel", titleMode: "标题并入正文" },
  channels: { label: "视频号", ratio: 9 / 16, cover: "6:7 主页封面", content: "9:16 或 16:9", surface: "reel", titleMode: "标题并入正文" },
  wechat: { label: "视频号", ratio: 9 / 16, cover: "6:7 主页封面", content: "9:16 或 16:9", surface: "reel", titleMode: "标题并入正文" },
  instagram: { label: "Instagram 图文", ratio: 4 / 5, cover: "4:5 信息流", content: "4:5 信息流 / 9:16 Reels", surface: "feed", titleMode: "标题并入正文" },
  youtube: { label: "YouTube 视频", ratio: 16 / 9, cover: "16:9", content: "16:9", surface: "feed", titleMode: "独立标题" },
  bilibili: { label: "哔哩哔哩视频", ratio: 16 / 9, cover: "4:3 列表 / 16:9 播放页", content: "16:9", surface: "feed", titleMode: "独立标题" },
  pinterest: { label: "Pinterest Pin", ratio: 2 / 3, cover: "2:3", content: "2:3", surface: "feed", titleMode: "标题并入正文" },
  x: { label: "X 帖子", ratio: 16 / 9, cover: "1.91:1 / 1:1 / 4:5", content: "按素材比例展示", surface: "feed", titleMode: "标题并入正文" },
  threads: { label: "Threads 帖子", ratio: 4 / 5, cover: "4:5", content: "4:5 信息流", surface: "feed", titleMode: "标题并入正文" },
  kuaishou: { label: "快手短视频", ratio: 9 / 16, cover: "与视频同尺寸", content: "9:16 或 16:9", surface: "reel", titleMode: "标题并入正文" },
};
const formatFor = (platform: string, draft?: Draft): PlatformFormat => {
  const base = platformFormats[platform] || { label: "常规图文", ratio: 4 / 5, cover: "按素材比例", content: "按素材比例", surface: "feed" as const, titleMode: "独立标题" as const };
  const hasVideo = !!draft?.files.some((file) => /\.(mp4|mov|webm)$/i.test(file));
  if (platform === "instagram" && hasVideo) return { ...base, label: "Instagram Reels", ratio: 9 / 16, cover: "9:16", content: "9:16 Reels", surface: "reel" };
  return base;
};
const week = ["日", "一", "二", "三", "四", "五", "六"];
const dateTimeLabel = (t: number | null | undefined) => {
  if (!t) return "时间待定";
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${week[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
type IconName = "plus" | "close" | "chevronUp" | "chevronDown" | "chevronLeft" | "chevronRight" | "check" | "spark" | "heart" | "comment" | "share" | "save" | "more";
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
    : name === "share" ? <path d="m5 15 10-6m0 0-3-3m3 3-1 4M5 15l-1 3 3-1" />
    : name === "save" ? <path d="M5 3h10l2 2v12H5Z M8 3v5h6V3M8 17v-5h6v5" />
    : name === "more" ? <><circle cx="5" cy="10" r=".8" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r=".8" fill="currentColor" stroke="none"/><circle cx="15" cy="10" r=".8" fill="currentColor" stroke="none"/></>
    : <path d="m10 2 1.5 6.5L18 10l-6.5 1.5L10 18l-1.5-6.5L2 10l6.5-1.5z" />;
  return <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{content}</svg>;
}
const groupKey = (a: SpaceAccount) => a.personaId?.trim() || "";
const groupTitle = (a: SpaceAccount) => a.personaName?.trim() || "未命名人设";
const draftFor = (state: GroupState, id: string) => state.drafts[id] || emptyDraft();
function createGroupState(accounts: SpaceAccount[], old?: Partial<GroupState>): GroupState {
  const source = old?.source || emptyDraft();
  const drafts = { ...(old?.drafts || {}) };
  for (const account of accounts) if (!drafts[account.id]) drafts[account.id] = old?.adapted?adaptDraft(source,account.platform):{ ...source, files: [...source.files] };
  return { origin:old?.origin, adapted:old?.adapted, source, drafts, customized: { ...(old?.customized || {}) }, selected: (old?.selected || []).filter((id) => accounts.some((a) => a.id === id)), time: old?.time || "", timed: !!old?.timed, jobs: old?.jobs || [] };
}
function readSaved(): Record<string, GroupState> {
  try { return JSON.parse(localStorage.getItem(historyKey) || "{}"); } catch { return {}; }
}
function RegionTag({ region }: { region: "cn" | "gl" }) { return <span className={`bc-region ${region}`}>{region === "gl" ? "海外" : "国内"}</span>; }
function PlatformMark({account:a}:{account:SpaceAccount}) {
  return a.platformIcon ? <img width="28" height="28" src={a.platformIcon} alt={a.platformName} title={a.platformName}/> : <span>{a.platformName}</span>;
}
function Status({ account, blocked, submitted }: { account: SpaceAccount; blocked?: string; submitted?: boolean }) {
  const state = account.blocked || blocked ? "blocked" : submitted ? "queued" : "ready";
  const text = account.blocked || blocked ? (blocked || account.blocked || "不可用") : submitted ? "已提交 · 待验证" : "账号可用";
  return <span className={`bc-status ${state}`}><i />{text}</span>;
}
const mediaPreviewCache = new Map<string, Promise<string>>();
function previewMedia(file:string, publish:Publisher) {
  const cached=mediaPreviewCache.get(file);
  if(cached)return cached;
  const pending=publish.preview?.(file) ?? Promise.resolve("");
  mediaPreviewCache.set(file,pending);
  return pending;
}
function MediaThumb({file,publish,lazy=false}:{file:string;publish:Publisher;lazy?:boolean}){
  const [src,set]=useState("");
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
  const video=/\.(mov|mp4|webm)$/i.test(file);
  if(!visible)return <span ref={anchor} className="bc-media-loading" aria-label={name}>等待预览…</span>;
  return src ? (video ? <video className="bc-thumb" src={src} controls preload="metadata" title={name}/> : <img className="bc-thumb" alt={name} title={name} src={src} loading="lazy"/>) : <span className="bc-media-loading" aria-label={name}>正在读取…</span>
}
type GrowingTextareaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & { value: string; onChange: (value: string) => void };
function GrowingTextarea({ value, onChange, rows = 5, ...props }: GrowingTextareaProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const resize = () => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  };
  useEffect(resize, [value]);
  return <textarea {...props} ref={ref} rows={rows} value={value} onChange={(event) => { onChange(event.target.value); requestAnimationFrame(resize); }} />;
}
function SortableMedia({ files, publish, onChange, onCover, cover }: { files: string[]; publish: Publisher; onChange: (files: string[]) => void; onCover?: (file: string) => void; cover?: string }) {
  const [dragging, setDragging] = useState<number | null>(null);
  const move = (to: number) => {
    if (dragging == null || dragging === to) return;
    const next = [...files]; const [item] = next.splice(dragging, 1); next.splice(to, 0, item); onChange(next); setDragging(null);
  };
  return <div className="bc-media-order">{files.map((file, i) => <figure key={file + i} draggable onDragStart={() => setDragging(i)} onDragOver={e => e.preventDefault()} onDrop={() => move(i)} className={dragging === i ? "dragging" : ""}>
    <div className="bc-media-index">{i + 1}{onCover && <button type="button" className={cover === file ? "is-cover" : ""} onClick={() => onCover(file)}>{cover === file ? <><Icon name="check" size={12}/> 封面</> : "设为封面"}</button>}</div>
    <MediaThumb file={file} publish={publish}/>
    <figcaption title={file}>{file.split(/[\\/]/).pop()}</figcaption>
  </figure>)}</div>;
}
function DraftPreview({ account, draft, publish, expanded = false }: { account: SpaceAccount; draft: Draft; publish: Publisher; expanded?: boolean }) {
  const coverIndex = Math.max(0, draft.files.findIndex((file) => file === draft.cover));
  const [activeIndex, setActiveIndex] = useState(coverIndex);
  useEffect(() => { setActiveIndex(coverIndex); }, [account.id, draft.cover, draft.files.join("\u0001")]);
  const activeFile = draft.files[activeIndex] || draft.cover || draft.files[0];
  const video = !!activeFile && /\.(mp4|mov|webm)$/i.test(activeFile);
  const filled = !!draft.title.trim() || !!draft.body.trim() || draft.files.length > 0;
  const format = formatFor(account.platform, draft);
  const cycle = (step: number) => setActiveIndex((index) => draft.files.length ? (index + step + draft.files.length) % draft.files.length : 0);
  const action = (name: IconName, label: string, count?: string) => <button type="button" className="bc-preview-action" aria-label={label} onClick={(event) => event.stopPropagation()}><Icon name={name} size={expanded ? 19 : 15}/>{count && <small>{count}</small>}</button>;
  return <div className={`bc-preview-card ${format.surface === "reel" ? "is-reel" : ""} ${expanded ? "is-expanded" : ""}`}>
    <div className="bc-preview-top"><span className="bc-preview-avatar">{account.avatar?<img width="100%" height="100%" style={{borderRadius:"50%"}} src={account.avatar} alt=""/>:account.handle.replace(/^@/,"").slice(0,1)||"号"}</span><b>{account.handle}</b><span className="bc-preview-more" aria-label="更多"><Icon name="more" size={15}/></span></div>
    <div className="bc-visual" style={{aspectRatio: format.ratio}}>
      {activeFile ? <><MediaThumb file={activeFile} publish={publish}/><small>{video?"视频":draft.files.length > 1 ? `${activeIndex + 1} / ${draft.files.length}` : "图片"}</small></> : filled ? "文字帖" : "待填写内容"}
      {draft.files.length > 1 && <>
        <button type="button" className="bc-carousel-nav prev" aria-label="上一张素材" onClick={(event) => { event.stopPropagation(); cycle(-1); }}><Icon name="chevronLeft" size={15}/></button>
        <button type="button" className="bc-carousel-nav next" aria-label="下一张素材" onClick={(event) => { event.stopPropagation(); cycle(1); }}><Icon name="chevronRight" size={15}/></button>
        <div className="bc-carousel-dots" aria-label="选择素材">{draft.files.map((file, index) => <button type="button" key={file + index} className={index === activeIndex ? "on" : ""} aria-label={`第 ${index + 1} 张素材`} onClick={(event) => { event.stopPropagation(); setActiveIndex(index); }}/>)}</div>
      </>}
      {format.surface === "reel" && <div className="bc-preview-rail" aria-label="互动预览">{action("heart", "点赞", "1.2k")}{action("comment", "评论", "36")}{action("save", "收藏", "收藏")}{action("share", "分享", "分享")}</div>}
    </div>
    {!!draft.files.length && <div className="bc-asset-strip" aria-label="全部素材">{draft.files.map((file,i)=><figure key={file+i} className={i===activeIndex?"is-cover":""} onClick={(event) => { event.stopPropagation(); setActiveIndex(i); }}><MediaThumb file={file} publish={publish} lazy={i!==activeIndex}/><figcaption>{i+1}</figcaption></figure>)}</div>}
    <div className="bc-preview-copy">{draft.title ? <span className="bc-preview-title">{draft.title}</span> : <span className="bc-preview-title bc-copy-placeholder">{draft.body?"":"未填写标题"}</span>}<p>{draft.body || "正文会显示在这里"}</p><small>{draft.tags || "未添加话题"}</small></div>
    {format.surface === "feed" && <div className="bc-preview-actions" aria-label="互动预览">{action("heart", "点赞", "1.2k")}{action("comment", "评论", "36")}{action("share", "分享")}{<span className="grow"/>}{action("save", "收藏")}</div>}
    <div className="bc-format-note"><span>{format.label}</span><span>封面 {format.cover}</span><span>内容 {format.content}</span></div>
  </div>;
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
function GroupPicker({ groupName, accounts, groups, onChange }: { groupName: string; accounts: SpaceAccount[]; groups: { id: string; name: string; count: number }[]; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return <div className="bc-group-wrap"><button className="bc-group-button" onClick={() => setOpen(!open)}><span className="bc-group-avatar">{groupName.slice(0, 1)}</span><span><b>{groupName}</b><small>一个人设 · {accounts.length} 个账号</small></span><span className="bc-chevron"><Icon name={open ? "chevronUp" : "chevronDown"} size={14}/></span></button>{open && <div className="bc-group-menu"><p>切换账号组 · 草稿、审核、进度隔离</p>{groups.map((group, index) => <button key={group.id} className={group.name === groupName ? "selected" : ""} onClick={() => { onChange(group.id); setOpen(false); }}><span className={`bc-group-avatar ${index % 2 ? "alt" : ""}`}>{group.name.slice(0, 1)}</span><span><b>{group.name}</b><small>{group.count} 个平台账号 · 独立工作组</small></span>{group.name === groupName && <Icon name="check" size={15}/>}</button>)}</div>}</div>;
}

export default function Broadcast({ accounts = [], publish, toast, adapt, tab, insights, addAccount, navigation }: SpaceProps) {
  const validAccounts = useMemo(() => accounts.filter((a) => !!groupKey(a) && !!a.personaName?.trim()), [accounts]);
  const groups = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>();
    for (const a of validAccounts) { const id = groupKey(a); const current = map.get(id); map.set(id, { id, name: current?.name || groupTitle(a), count: (current?.count || 0) + 1 }); }
    return [...map.values()];
  }, [validAccounts]);
  const requested=tab?.startsWith("seed:")?tab.slice(5):"";
  const approved=adapt?.approved??[];
  const initial=adapt?.chatDraft||approved.find(x=>x.id===requested);
  const [activeGroupId, setActiveGroupId] = useState(validAccounts.find(a=>a.id===(initial?.accountId ?? (tab?.startsWith("account:") ? tab.slice(8) : "")))?.personaId??"");
  const [sourceId,choose]=useState(requested);
  const selectedSource=approved.find(x=>x.id===sourceId);
  const [workspace,switchTo]=useState("");
  const key=workspace||activeGroupId;
  const [groupStates, setGroupStates] = useState<Record<string, GroupState>>(() => readSaved());
  const [editing, setEditing] = useState<SpaceAccount | null>(null);
  const [stage, setStage] = useState<"compose"|"preview"|"log"|"drafts">(tab==="log"?"log":tab==="drafts"?"drafts":"compose");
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
  const requestSeq = useRef(0);
  const confirm = useRef<HTMLDialogElement>(null);
  const editorDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (!activeGroupId && groups[0]) setActiveGroupId(groups[0].id); else if (activeGroupId && !groups.some((g) => g.id === activeGroupId)) setActiveGroupId(groups[0]?.id || ""); }, [activeGroupId, groups]);
  const activeAccounts = useMemo(() => validAccounts.filter((a) => groupKey(a) === activeGroupId), [validAccounts, activeGroupId]);
  useEffect(() => {
    if (!activeGroupId) return;
    setGroupStates(prev => {
      const saved = prev[key];
      if (saved && activeAccounts.every(a=>saved.drafts[a.id]) &&
          saved.selected.every(id=>activeAccounts.some(a=>a.id===id))) return prev;
      return { ...prev, [key]: createGroupState(activeAccounts, saved) };
    });
  }, [key, activeGroupId, activeAccounts]);
  const state = groupStates[key] || createGroupState(activeAccounts);
  const accountLink = (account: SpaceAccount) => <button type="button" className="account-link bc-account-link" onClick={(e) => { e.stopPropagation(); navigation?.account(account.id); }}>{account.handle}</button>;
  const openExpanded = (account: SpaceAccount) => setExpandedAccount(account);
  const updateState = (patch: Partial<GroupState>) => setGroupStates((prev) => ({ ...prev, [key]: { ...createGroupState(activeAccounts, prev[key]), ...patch } }));
  useEffect(() => { try { localStorage.setItem(historyKey, JSON.stringify(groupStates)); } catch { /* storage is optional */ } }, [groupStates]);
  const conflicts = useMemo(() => {
    const byPlatform = new Map<string, SpaceAccount[]>();
    for (const account of activeAccounts) byPlatform.set(account.platform, [...(byPlatform.get(account.platform) || []), account]);
    return new Map([...byPlatform.values()].filter((list) => list.length > 1).flatMap((list) => list.map((a) => [a.id, `同一账号组存在多个${a.platformName}账号，无法猜测发布目标`] as const)));
  }, [activeAccounts]);
  const blockedReason = (account: SpaceAccount) => account.blocked || conflicts.get(account.id) || "";
  const available = activeAccounts.filter((a) => !blockedReason(a));
  const selected = state.selected.filter((id) => available.some((a) => a.id === id));
  const shown = activeAccounts;
  const selectedAccounts = activeAccounts.filter(a=>selected.includes(a.id));
  const previewShown = shown.filter(a=>previewRegion === "all" || (previewRegion === "need" ? !!blockedReason(a) : a.region === previewRegion));
  const plannedAt = state.timed ? new Date(state.time).getTime() : null;
  const timeLabel = plannedAt ? dateTimeLabel(plannedAt) + "（本机时间）" : "确认后尽快执行";
  const validateTime = () => {
    if (state.timed && (!plannedAt || plannedAt<=Date.now())) {
      setError("请选择未来的发布时间"); return false;
    }
    return true;
  };
  const targetAccounts = confirmIds.map((id) => activeAccounts.find((a) => a.id === id)).filter(Boolean) as SpaceAccount[];
  const allSelected = available.length > 0 && selected.length === available.length;
  const saveDraft = (id: string, patch: Partial<Draft>) => updateState({ drafts: { ...state.drafts, [id]: { ...draftFor(state, id), ...patch, files: patch.files ? [...patch.files] : [...draftFor(state, id).files] } }, customized: { ...state.customized, [id]: true } });
  const saveSource = (patch: Partial<Draft>) => {
    const source = { ...state.source, ...patch, files: patch.files ? [...patch.files] : [...state.source.files] };
    const drafts=Object.fromEntries(activeAccounts.map(a=>[a.id,state.customized[a.id]?draftFor(state,a.id):state.adapted?adaptDraft(source,a.platform):{...source,files:[...source.files]}]));
    updateState({ source, drafts }); setReviewAck({});
  };
  const incoming=adapt?.chatDraft;
  const initialImport=useRef(false);
  useEffect(()=>{
    if(initialImport.current || (!incoming && !requested) || !activeGroupId || !activeAccounts.length)return;
    initialImport.current=true;
    if(incoming){
      if(!activeAccounts.some(a=>a.id===incoming.accountId)){setError("原稿所属账号不可用，请重新核对");return}
      const slot=activeGroupId+"@chat:"+incoming.id;
      const source={title:incoming.title,body:incoming.body,files:incoming.files,tags:""};
      setGroupStates(prev=>({...prev,[slot]:createGroupState(activeAccounts,{source,adapted:false,selected:activeAccounts.map(a=>a.id)})}));
      switchTo(slot); setPreviewRegion("all"); setStage("preview");
    }else if(selectedSource)void importApproved();
    else setError("审核稿已变更，请重新选择");
  },[requested,incoming,activeGroupId,activeAccounts,selectedSource]);
  const importApproved=async()=>{
    if(!adapt||!selectedSource)return;
    const account=activeAccounts.find(a=>a.id===selectedSource.accountId);
    if(!account){setError("原稿账号不在当前人设组，请先核对账号归属");return}
    try{
      const {revision,...source}=await adapt.load(selectedSource.id);
      const origin=selectedSource.id+":"+revision, slot=activeGroupId+"@"+origin;
      const drafts=Object.fromEntries(activeAccounts.map(a=>[a.id,adaptDraft(source,a.platform)]));
      setGroupStates(prev=>({...prev,[slot]:prev[slot]||createGroupState(activeAccounts,{source,drafts,origin,adapted:false,selected:activeAccounts.map(a=>a.id)})}));
      setError("");switchTo(slot);setPreviewRegion("all");setStage("preview");setChecks({});setReviewAck({});
    }catch(e){setError(String(e))}
  };
  const applyVariants=()=>{
    if (!validateTime() || !selected.length || !state.source.body.trim()) return;
    const drafts=Object.fromEntries(activeAccounts.map(a=>[a.id,state.customized[a.id]?draftFor(state,a.id):adaptDraft(state.source,a.platform)]));
    setError(""); setPreviewRegion("all"); setStage("preview");
    updateState({drafts,adapted:true});setChecks({});setReviewAck({});
    toast("已适配标题、分段和话题，保留手动修改和原始素材");
  };
  const openEdit = (account: SpaceAccount) => { setEditing(account); setDraftEdit({ ...draftFor(state, account.id), files: [...draftFor(state, account.id).files] }); requestAnimationFrame(() => editorDialog.current?.showModal()); };
  const saveEdit = () => { if (!editing) return; saveDraft(editing.id, { ...draftEdit, files: [...draftEdit.files] }); editorDialog.current?.close(); setEditing(null); setChecks({}); toast("已保存该平台版本；其他账号版本未改变"); };
  const pickMedia = async (accountId: string, editingCopy = false, sourceCopy = false) => { try { const picked = await publish?.pickMedia(); if (!picked?.length) return; if (picked.length > 9 || (picked.length > 1 && picked.some((f) => /\.(mov|mp4)$/i.test(f)))) throw new Error("请选择最多 9 张图片，或 1 个视频"); if (editingCopy) setDraftEdit((prev) => ({ ...prev, files: [...picked], cover: prev.cover && picked.includes(prev.cover) ? prev.cover : picked[0] })); else if (sourceCopy) saveSource({ files: picked, cover: state.source.cover && picked.includes(state.source.cover) ? state.source.cover : picked[0] }); else saveDraft(accountId, { files: picked, cover: picked[0] }); setChecks({}); } catch (e) { setError(String(e)); } };
  const makePost = (account: SpaceAccount): Post => { const draft = draftFor(state, account.id); const files = draft.cover ? [draft.cover, ...draft.files.filter(file => file !== draft.cover)] : [...draft.files]; return { accountIds: [account.id], title: draft.title.trim(), body: [draft.body.trim(), draft.tags.trim()].filter(Boolean).join("\n\n"), files }; };
  const runChecks = async (ids: string[]) => {
    if (!publish || !ids.length || busy) return;
    const requestId = ++requestSeq.current;
    setChecking(true); setError(""); setChecks({}); setReviewAck({});
    try {
      const pairs = await Promise.all(ids.map(async (id) => { const account = activeAccounts.find((a) => a.id === id); if (!account) throw new Error("账号已离开当前账号组，请重新选择"); const post = makePost(account); if (blockedReason(account)) return [id, { post, report: { fingerprint: "blocked", rows: [{ accountId: id, handle: account.handle, platform: account.platform, blocked: [blockedReason(account)], review: [] }] } }] as const; return [id, { post, report: await publish.check(post) }] as const; }));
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
      if (created.length) { const jobs = [...created, ...state.jobs].slice(0, 50); updateState({ jobs }); localStorage.setItem(historyKey, JSON.stringify({ ...groupStates, [key]: { ...state, jobs } })); }
      if (failures.length) setError(`部分账号未提交：${failures.join("；")}`); else toast("已为各账号创建独立手机任务；公开状态仍需回收证据验证");
      if (!failures.length) { updateState({ selected: [] }); confirm.current?.close(); setStage("log"); }
    } catch(e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  if (!publish) return <p className="page">此版本缺少发帖能力，请更新 Loop。</p>;
  const ungrouped = accounts.length - validAccounts.length;
  const activity=Object.values(groupStates).flatMap(group=>group.jobs||[]).filter(job=>activeAccounts.some(a=>a.id===job.accountId));
  const log=Array.from(new Map([...activity,...(publish.receipts||[])].filter(job=>activeAccounts.some(a=>a.id===job.accountId)).map(j=>[j.taskId,j])).values()).sort((a,b)=>b.submittedAt-a.submittedAt);
  const groupName = groups.find((g) => g.id === activeGroupId)?.name || "未选择账号组";
  const scheduled = publish.scheduled;
  const switchGroup = (id:string) => {
    switchTo(""); choose(""); setActiveGroupId(id); setChecks({}); setError(""); setStage("compose");
  };
  const toggleTarget = (id:string,on:boolean) => updateState({
    selected:on ? [...selected,id] : selected.filter(x=>x!==id)
  });
  const compose = stage==="compose";
  return <div className="bc-space" data-chat-context data-chat-context-key={"broadcast:"+key}
    data-chat-context-title={state.source.title || "分发原稿"}
    data-chat-context-evidence={[state.source.title, state.source.body, state.source.tags, state.source.files.map(file=>file.split(/[\\/]/).pop()).join("、")].filter(Boolean).join("\n")}>
    <header className="bc-header">
      <div>
        <div className="bc-eyebrow"><span className="bc-space-mark"><Icon name="spark" size={13}/></span> 分发空间</div>
        <h1>{compose ? "准备帖子" : stage==="log" ? "发布记录" : stage==="drafts" ? "草稿箱" : "确认平台版本"}</h1>
      </div>
      <div className="bc-tools">
        <button className="btn" onClick={()=>{setStage(stage==="log"?"compose":"log");setError("")}}>
          {stage==="log"?"返回原稿":"发布记录"+(scheduled.length?" · "+scheduled.length:"")}
        </button>
        <button className="btn" onClick={()=>{setStage(stage==="drafts"?"compose":"drafts");setError("")}}>{stage==="drafts"?"返回分发":"草稿箱"}</button>
        {groups.length>0 && <GroupPicker groupName={groupName} accounts={activeAccounts} groups={groups} onChange={switchGroup}/>}
      </div>
    </header>
    {error && <p role="alert" className="bc-error">{error}</p>}
    {compose && <>
      <div className="bc-compose">
        <section className="bc-editor">
          <div className="bc-tools"><h2>01　原稿</h2>
            {adapt && approved.some(w=>activeAccounts.some(a=>a.id===w.accountId)) && <>
              <select aria-label="已审核的原稿" value={sourceId} onChange={e=>choose(e.target.value)}>
                <option value="">选择审核稿</option>
                {approved.filter(w=>activeAccounts.some(a=>a.id===w.accountId)).map(w=>
                  <option key={w.id} value={w.id}>{w.title} · 第 {w.revision} 版</option>)}
              </select>
              <button className="btn sm" disabled={!selectedSource || busy} onClick={importApproved}>导入</button>
            </>}
            {workspace && <button className="btn sm" onClick={()=>switchGroup(activeGroupId)}>返回组内原稿</button>}
            {!workspace && (state.source.body || state.source.files.length>0) && <button className="btn sm" onClick={()=>{
              if(window.confirm("新建帖子将清空当前原稿和微调版本，已提交的任务不受影响。")) {
                updateState(createGroupState(activeAccounts,{jobs:state.jobs}));choose("");setError("");
              }
            }}>新建帖子</button>}
            {!workspace && <button className="btn sm" onClick={()=>toast("原稿已保存到草稿箱")}>保存草稿</button>}
          </div>
          <label className="bc-field-label">标题<input aria-label="原稿标题" className="bc-title" value={state.source.title} placeholder="这条内容的标题" onChange={e=>saveSource({title:e.target.value})}/></label>
          <label className="bc-field-label">正文<GrowingTextarea aria-label="原稿正文" value={state.source.body} placeholder="写下正文，Loop 会为选中的平台分别排版。" onChange={body=>saveSource({body})}/></label>
          <label className="bc-field-label">话题<input aria-label="原稿话题" value={state.source.tags} placeholder="#话题（可选）" onChange={e=>saveSource({tags:e.target.value})}/></label>
          <div className="bc-media-heading"><b>素材与封面</b><small>拖动调整顺序，指定封面后会用于预览和发布</small></div>
          <div className="bc-media-strip">
            <SortableMedia files={state.source.files} publish={publish} cover={state.source.cover} onChange={files=>saveSource({files})} onCover={cover=>saveSource({cover})}/>
            {state.source.files.map((file,i)=><button key={file+i} className="btn sm gh" onClick={()=>saveSource({files:state.source.files.filter((_,j)=>i!==j), cover:state.source.cover===file?"":state.source.cover})}>移除第 {i+1} 张</button>)}
            <button className="btn" onClick={()=>void pickMedia("",false,true)}><Icon name="plus" size={14}/>{state.source.files.length?"重新选择":"图片或视频"}</button>
            <small>最多 9 张图片或 1 个视频</small>
          </div>
        </section>
        <section className="bc-destinations">
          <div className="bc-tools"><h2>02　选择平台</h2>
            <button className="btn sm" onClick={addAccount}>添加账号</button>
            {available.length>1 && <button className="btn sm" onClick={()=>updateState({selected:allSelected?[]:available.map(a=>a.id)})}>{allSelected?"取消全选":"全选"}</button>}
          </div>
          {activeAccounts.map(a=><label className="bc-target-row" key={a.id}>
            <input type="checkbox" aria-label={"选择发布到 "+a.handle} checked={selected.includes(a.id)} disabled={!!blockedReason(a)} onChange={e=>toggleTarget(a.id,e.target.checked)}/>
            <PlatformMark account={a}/><div><b>{a.platformName}</b><small>{accountLink(a)} · {a.phone}</small>
            {blockedReason(a) && <small className="down">{blockedReason(a)}</small>}</div>
          </label>)}
          {!activeAccounts.length && <p>先添加一个账号，即可选择发布平台。</p>}
          {!!ungrouped && <p>{ungrouped} 个账号未关联人设，请先补齐归属。</p>}
          <h2>03　发布时间</h2>
          <div className="bc-segment">
            <button className={!state.timed?"on":""} onClick={()=>updateState({timed:false})}>尽快发布</button>
            <button className={state.timed?"on":""} onClick={()=>updateState({timed:true})}>定时发布</button>
          </div>
          {state.timed && <>
            <input type="datetime-local" aria-label="发布时间" value={state.time} onChange={e=>{updateState({time:e.target.value});setError("")}}/>
            <small>按本机时间排队。请保持电脑和 Loop 运行，保留原始素材。超过 15 分钟未启动或复检不通过时，需重新确认。</small>
          </>}
          {Object.keys(state.customized).some(id=>selected.includes(id)) && <small>保留已微调的平台版本。</small>}
          <button className="btn primary" disabled={!selected.length || !state.source.body.trim() || (state.timed && !state.time)} onClick={applyVariants}>交给 Loop 适配{selected.length ? " · "+selected.length+" 个平台" : ""}</button>
          <small>下一步可逐条微调，最终确认前不会发布。</small>
        </section>
      </div>
    </>}
    {stage==="preview" && <>
      <div className="bc-source-summary">
        <details>
          <summary><b>原稿</b><span>{state.source.title || "未命名原稿"} · {state.source.files.length ? `${state.source.files.length} 份素材` : "文字内容"}</span></summary>
          <div className="bc-source-body">
            <strong>{state.source.title || "未填写标题"}</strong>
            <p>{state.source.body || "未填写正文"}</p>
            {state.source.tags && <small>{state.source.tags}</small>}
            {!!state.source.files.length && <div className="bc-mini">{state.source.files.map(file=><MediaThumb key={file} file={file} publish={publish}/>)}</div>}
            <button className="btn sm" onClick={()=>setStage("compose")}>返回修改原稿</button>
          </div>
        </details>
      </div>
      <div className="bc-preview-toolbar">
        <div><b>平台成稿</b><small>先逐平台看最终效果，再决定本次发布范围</small></div>
        <div className="bc-segment" role="tablist" aria-label="平台预览筛选">
          {([ ["all","全部"], ["gl","海外"], ["cn","国内"], ["need","待检查"] ] as const).map(([key,label])=><button key={key} className={previewRegion===key?"on":""} onClick={()=>setPreviewRegion(key)}>{label}{key==="all"?` · ${shown.length}`:""}</button>)}
        </div>
        <button className="btn sm" onClick={()=>scopeDialog.current?.showModal()}>发布范围 · {selected.length}</button>
      </div>
      {!previewShown.length && <div className="bc-empty">当前筛选没有账号。发布范围仍由「发布范围」单独决定。</div>}
      <div className="bc-grid">{previewShown.map(account=><article className="bc-card" key={account.id} role="button" tabIndex={0} aria-label={`打开 ${account.platformName} 平台成稿预览`} onClick={()=>openExpanded(account)} onKeyDown={(event)=>{ if(event.key==="Enter" || event.key===" "){ event.preventDefault(); openExpanded(account); } }}>
        <div className="bc-card-head"><PlatformMark account={account}/><div className="grow"><b>{account.platformName} · {accountLink(account)}</b><small>{account.phone}</small></div><RegionTag region={account.region}/></div>
        <DraftPreview publish={publish} account={account} draft={draftFor(state,account.id)}/>
        <div className="bc-card-foot" onClick={(event) => event.stopPropagation()}><small className="bc-adapt-note">{state.customized[account.id]?"已单独微调":adaptNote(draftFor(state,account.id),account.platform)}</small><Status account={account} blocked={blockedReason(account)}/>{!selected.includes(account.id) && <small className="bc-out-of-scope">未列入本次发布</small>}<button className="btn sm" onClick={()=>void runChecks([account.id])}>{checks[account.id]?"重新检查":"检查"}</button>
          {state.customized[account.id] && <button className="btn sm" onClick={()=>{
            const customized={...state.customized};delete customized[account.id];
            updateState({customized,drafts:{...state.drafts,[account.id]:adaptDraft(state.source,account.platform)}});
          }}>恢复适配</button>}
          <button className="btn sm" onClick={()=>openEdit(account)}>微调</button>
        </div>
      </article>)}</div>
      <div className="bc-bottom"><div className="bc-bottom-copy"><div><b>标题：</b>{state.source.title || "未填写标题"}</div><div><b>正文：</b>{state.source.body || "未填写正文"}</div></div><div className="bc-bottom-meta"><b>{timeLabel}</b><small>{selected.length} 个平台 · {groupName}</small></div>
        <div className="bc-bottom-actions"><button className="btn" onClick={()=>setStage("compose")}>返回原稿</button>
          <button className="btn primary" disabled={!selected.length || selected.length!==state.selected.length} onClick={openConfirm}>发布前检查 · {selected.length}</button></div>
      </div>
      {selected.length!==state.selected.length && <p role="alert">账号状态已变更，请返回原稿重新选择平台。</p>}
    </>}
    {stage==="drafts" && <>
      <p className="bc-disabled-mode">原稿会自动保存在本机。选中一个草稿即可继续编辑、选择平台并安排发布时间。</p>
      <section className="bc-log">
        {Object.entries(groupStates).filter(([,draft])=>draft.source?.title?.trim() || draft.source?.body?.trim() || draft.source?.files?.length).map(([draftKey,draft])=><button className="bc-draft-row" key={draftKey} onClick={()=>{switchTo(draftKey);setStage("compose");}}>
          <span><b>{draft.source.title || "未命名原稿"}</b><small>{draft.source.body?.slice(0,70) || "只有素材"}</small></span><span className="sp"/><span>{draft.source.files?.length || 0} 份素材　继续编辑</span>
        </button>)}
        {!Object.values(groupStates).some(draft=>draft.source?.title?.trim() || draft.source?.body?.trim() || draft.source?.files?.length) && <div className="bc-empty">还没有草稿。返回原稿开始编辑，Loop 会自动保存。</div>}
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
      <div className="bc-tools"><h2>手机任务 · {groupName}</h2>
        {insights && <button className="btn sm" onClick={insights.today}>到今天核实结果 </button>}
      </div>
      <section className="bc-log">{log.length ? log.map(job=><DeliveryRow key={job.taskId} job={job} publish={publish}/>) : <div className="bc-empty">本组暂无已提交的手机任务</div>}</section>
    </>}
    <dialog ref={previewDialog} className="bc-dialog bc-preview-dialog" onClose={() => setExpandedAccount(null)}>
      <div className="bc-dialog-top"><div><small>点击箭头或缩略图浏览全部素材</small><h2>{expandedAccount ? `${expandedAccount.platformName} · 平台成稿` : "平台成稿"}</h2></div><button className="icon" onClick={() => previewDialog.current?.close()}><Icon name="close" size={17}/></button></div>
      <div className="bc-dialog-body bc-expanded-preview">{expandedAccount && <DraftPreview expanded publish={publish} account={expandedAccount} draft={draftFor(state, expandedAccount.id)}/>}</div>
      <div className="bc-dialog-foot"><button className="btn" onClick={() => previewDialog.current?.close()}>返回平台成稿</button>{expandedAccount && <button className="btn primary" onClick={() => { const account = expandedAccount; previewDialog.current?.close(); openEdit(account); }}>微调本平台版本</button>}</div>
    </dialog>
    <dialog ref={scopeDialog} className="bc-dialog bc-scope-dialog">
      <div className="bc-dialog-top"><div><small>筛选只改变当前视图</small><h2>本次发布范围</h2></div><button className="icon" onClick={()=>scopeDialog.current?.close()}><Icon name="close" size={17}/></button></div>
      <div className="bc-dialog-body">
        <p className="bc-edit-tip">每个平台账号单独生成任务。这里的选择决定最终发布目标，海外和国内筛选不会改变它。</p>
        <div className="bc-confirm-targets">{activeAccounts.map(account=><label key={account.id} className="bc-target-row">
          <input type="checkbox" disabled={!!blockedReason(account)} checked={selected.includes(account.id)} onChange={e=>{toggleTarget(account.id,e.target.checked);setChecks({});setReviewAck({});}}/>
          <PlatformMark account={account}/><div className="grow"><b>{accountLink(account)}</b><small>{account.region==="gl"?"海外":"国内"} · {account.phone}</small></div><Status account={account} blocked={blockedReason(account)}/>
        </label>)}</div>
      </div>
      <div className="bc-dialog-foot"><button className="btn primary" onClick={()=>scopeDialog.current?.close()}>应用发布范围</button></div>
    </dialog>
    <dialog ref={confirm} className="bc-dialog" onCancel={(e) => { if (busy) e.preventDefault(); }} onClose={(e) => { if (busy) { e.preventDefault(); return; } requestSeq.current++; setChecks({}); setReviewAck({}); setChecking(false); }}><div className="bc-dialog-top"><div><small>核对目标、内容和设备</small><h2>确认本次发布</h2></div><button className="icon" disabled={busy} onClick={() => { if (!busy) confirm.current?.close(); }}><Icon name="close" size={17}/></button></div><div className="bc-dialog-body">{checking ? <div className="bc-checking">正在逐账号检查手机、应用和账号…<span /></div> : <><div className="bc-confirm-summary"><span className="bc-group-avatar">{groupName.slice(0, 1)}</span><div><b>{groupName}</b><small>账号组 · {timeLabel}</small></div><strong>{targetAccounts.length} 个目标</strong></div><div className="bc-confirm-mode"><label>审批策略</label><span className="bc-disabled-mode">人工确认 · 每个账号先检查，再逐个提交</span></div><div className="bc-confirm-targets">{selectedAccounts.map((account) => <label key={account.id} className="bc-target-row"><input type="checkbox" disabled={busy || !!blockedReason(account)} checked={confirmIds.includes(account.id)} onChange={(e) => { if (busy) return; const next = e.target.checked ? [...confirmIds, account.id] : confirmIds.filter((id) => id !== account.id); requestSeq.current++; setConfirmIds(next); setChecks({}); }}/><PlatformMark account={account}/><div className="grow"><b>{accountLink(account)}</b><small>{account.region === "gl" ? "海外" : "国内"} · {account.phone}{blockedReason(account) ? ` · ${blockedReason(account)}` : ""}</small></div><Status account={account} blocked={blockedReason(account)} submitted={state.jobs.some((job) => job.accountId === account.id)}/></label>)}</div>{confirmIds.length !== targetAccounts.length && <div role="alert" className="bc-alert">账号组已变化，请返回重新选择发布账号。</div>}{targetAccounts.length === 0 && <div className="bc-alert">请至少选择一个可发布目标。冲突、失效或缺少可信身份的账号已禁用。</div>}{targetAccounts.some((a) => !checks[a.id]) && !checking && <div className="bc-alert">发布范围变化后必须重新检查每个账号。</div>}{targetAccounts.map((account) => { const entry = checks[account.id]; if (!entry) return null; const rows = entry.report.rows; const needsAck = rows.some((row) => row.review.length > 0); return <div className="bc-check-row" key={account.id}><b>{accountLabel(account)}</b><div className="bc-mini">{entry.post.files.map((file,i)=><MediaThumb key={i} file={file} publish={publish}/>)}</div><div className="bc-final">{[entry.post.title,entry.post.body,entry.post.files.map(f=>f.split(/[\\/]/).pop()).join("、"),timeLabel].filter(Boolean).join("\n")}</div>{rows.flatMap((row) => row.blocked).map((reason) => <small className="error" key={reason}>无法发布 · {reason}</small>)}{rows.flatMap((row) => row.review).map((reason) => <small className="warning" key={reason}>请核对 · {reason}</small>)}{needsAck ? <label className="bc-review"><input type="checkbox" disabled={busy} checked={!!reviewAck[account.id]} onChange={(e) => setReviewAck({ ...reviewAck, [account.id]: e.target.checked })}/>我已核对该账号的登录身份和待确认项</label> : <small className="ok">检查通过 · 已核对本次提交版本</small>}</div>; })}</>}</div>{error && <p role="alert" className="bc-error">{error}</p>}<div className="bc-dialog-foot"><button className="btn" disabled={busy} onClick={() => { if (!busy) confirm.current?.close(); }}>返回修改</button><button className="btn" disabled={busy || !confirmIds.length || checking} onClick={() => void runChecks(confirmIds)}>重新检查</button><button className="btn primary" disabled={busy || checking || !targetAccounts.length || targetAccounts.length !== confirmIds.length || targetAccounts.length !== Object.keys(checks).length || targetAccounts.some((a) => blockedReason(a) || !checks[a.id] || !canAuthorizeReport(checks[a.id].report, a.id, reviewAck))} onClick={() => void submit()}>{busy ? "提交中…" : `${state.timed?"确认定时发布":"确认发布"} · ${targetAccounts.length}`}</button></div></dialog>
    {editing && <dialog ref={editorDialog} className="bc-dialog bc-edit-dialog" onClose={() => setEditing(null)}><div className="bc-dialog-top"><div><small><PlatformMark account={editing}/> {accountLink(editing)}</small><h2>微调本平台版本</h2></div><button className="icon" onClick={() => editorDialog.current?.close()}><Icon name="close" size={17}/></button></div><div className="bc-editor-layout"><DraftPreview publish={publish} account={editing} draft={draftEdit}/><div className="bc-form"><p className="bc-edit-tip">这里保存的是 <b><PlatformMark account={editing}/> {accountLink(editing)}</b> 的独立版本，不会改动其他账号。请检查标题、话题和实际素材。图片保留原比例。</p><label>标题<input value={draftEdit.title} onChange={(e) => setDraftEdit({ ...draftEdit, title: e.target.value })}/></label><label>正文<GrowingTextarea value={draftEdit.body} onChange={(body) => setDraftEdit({ ...draftEdit, body })}/></label><label>话题<input value={draftEdit.tags} onChange={(e) => setDraftEdit({ ...draftEdit, tags: e.target.value })} placeholder="可编辑话题，例如 #旅行 #原声"/></label><div className="bc-media-heading"><b>素材与封面</b><small>拖动调整这个平台版本的顺序</small></div><SortableMedia files={draftEdit.files} publish={publish} cover={draftEdit.cover} onChange={files=>setDraftEdit({...draftEdit,files})} onCover={cover=>setDraftEdit({...draftEdit,cover})}/><button className="btn sm" onClick={() => void pickMedia(editing.id, true)}><Icon name="plus" size={14}/> {draftEdit.files.length ? "重新选择素材" : "选择素材"}</button></div></div><div className="bc-dialog-foot"><button className="btn" onClick={() => editorDialog.current?.close()}>取消</button><button className="btn primary" onClick={saveEdit}>保存该平台版本</button></div></dialog>}
  </div>;
}
