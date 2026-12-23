import { MemorySheet } from "./ui/MemorySheet";
import { cycle } from "./cycle";
import { SpaceHost, spaceCatalog } from "./SpaceHost";
import React, { useCallback, useEffect, useState } from "react";
import "./loop.css";
import "./operations.css";
import "./workspace.css";
import "./brief.css";
import "./setup.css";
import "./conversation.css";
import { participation, related, views, type View, type Selection, type Discussion } from "./operations";
import { Management } from "./pages/Management";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loop, onChanged, PhoneView, setSkillNames, setSmaSpecs, SpaceDef, TodayView } from "./api";
import { Pip } from "./ui/Pip";
import { TeachPanel } from "./ui/Teach";
import { Trace } from "./ui/Trace";
import { Today } from "./pages/Today";

import { Chat } from "./pages/Chat";
import { Settings } from "./pages/Settings";
import { useAccount } from "./ui/Account";
import { FirstRun } from "./pages/FirstRun";
import { Screen } from "./ui/Screen";
import { Logo } from "./ui/Logo";
import { flashStage } from "./ui/stage";
import { FilesSheet, TransferChip } from "./ui/Files";
import { discuss, pendingIn, useChat } from "./pages/chatStore";
import { NewKind, NewTask } from "./ui/NewTask";
import { AddAccount, AddPhone } from "./ui/AddSheets";
import { SpaceStore } from "./pages/SpaceStore";
import { UpdateDialog, useUpdate } from "./ui/Update";
import { SmaEnvSheet, useSmaEnv } from "./ui/SmaEnv";
import { AdbSheet, useAdb } from "./ui/Adb";
import { ApprovalDock, useApproval } from "./ui/Approval";
import { QuickSheet } from "./ui/Guided";
import { TopCommandBar } from "./ui/TopCommandBar";
import { Icon, type IconName } from "./ui/icons";

import {browser,useBrowser} from "./browser";
export type Nav = { chatDraft?: NonNullable<import("../../spaces/sdk").SpaceProps["adapt"]>["chatDraft"]; page: "today" | "apps" | "acct" | "chat" | "phones" | "settings" | "first" | "dev" | "space"; id?: string; tab?: string; phoneId?: string; accountId?: string; focus?: string };

export interface FilesOptions {
  mode?: "transfer" | "import";
  onImported?: (paths: string[]) => void;
}
type SheetState = { kind:"memory"; accountId?:string; seed?:string } | { kind: "sma" } | {kind:"quick"|"teach"} | { kind: "adb" } | { kind: "files"; phoneId: string; options?: FilesOptions } | { kind: "new"; newKind?: NewKind; skill?: string } | { kind: "phone" } | { kind: "account"; phoneId?: string; browserPlatform?:string } | { kind: "spaces" } | null;

export interface Ctx {
  spaceBadge?: (id: string, count: number) => void;
  scheduled: Awaited<ReturnType<typeof loop.scheduledPosts>>;
  installed:string[];
  store:()=>void;
  go: (n: Nav) => void;
  pip: (phoneId: string) => void;
  trace: (runId: string) => void;
  toast: (msg: string, err?: boolean) => void;
  phones: PhoneView[];
  taken: string[];
  refresh: () => void;
  today: TodayView | null;
  newTask: (skill?: string, kind?: NewKind) => void;
  addPhone: () => void;
  addAccount: (phoneId?: string, browserPlatform?:string) => void;
  /** 传文件 with a phone */
  files: (phoneId: string, options?: FilesOptions) => void;
  /** 安装 / 更换 adb */
  adb: () => void;
  sma: ReturnType<typeof useSmaEnv>;
  openSma: () => void;
  /** 从当前工作区召回 Loop 对话，可带账号上下文 */
  openMemory: (accountId?:string,seed?:string)=>void;
  openChat: (context?: Discussion) => void;
  theme: "dark" | "light";
  setTheme: (theme: "dark" | "light") => void;
  railCompact: boolean;
  setRailCompact: (compact: boolean) => void;
  phoneDisplay: "floating" | "embedded";
  setPhoneDisplay: (display: "floating" | "embedded") => void;
}

const railIcons: Record<string, IconName> = { today: "today", acct: "account", chat: "chat", apps: "apps", phones: "phone" };
const RailIcon = ({ k, size = 23 }: { k: string; size?: number }) => <Icon name={railIcons[k] ?? "spark"} size={size} />;

/** Drag the window from empty parts of the title bar (double-click maximises, like a native bar). */
const dragWindow = (e: React.MouseEvent) => {
  if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, a, [data-nodrag]")) return;
  const w = getCurrentWindow();
  if (e.detail === 2) w.toggleMaximize();
  else w.startDragging();
};

export default function LoopApp() {
  const [nav, setNav] = useState<Nav>({ page: "today" });
  const [chatOpen, setChatOpen] = useState(false);
  const [view, setView] = useState<View>(() => {
    const last = localStorage.getItem("loop.view");
    return last === "phones" || last === "apps" ? last : "acct";
  });
  const [selection, setSelection] = useState<Selection>({});
  const [pinned, setPinned] = useState(() => localStorage.getItem("loop.dock") === "pinned");
  const [peek, setPeek] = useState(false);
  const pinDock = (on: boolean) => {
    setPinned(on);
    localStorage.setItem("loop.dock", on ? "pinned" : "off");
  };
  const [loadError, setLoadError] = useState("");
  const request = React.useRef(0);
  const [phones, setPhones] = useState<PhoneView[]>([]);
  const [scheduled,setScheduled] = useState<Ctx["scheduled"]>([]);
  const [taken, setTaken] = useState<string[]>([]);
  const [today, setToday] = useState<TodayView | null>(null);
  const [pip, setPip] = useState<string | null>(null);
  const [trace, setTrace] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; err?: boolean } | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("loop-theme") as any) ?? "dark");
  const [railCompact, setRailCompactState] = useState(() => localStorage.getItem("loop.rail") === "compact");
  const [phoneDisplay, setPhoneDisplayState] = useState<"floating" | "embedded">(() => localStorage.getItem("loop.phone-display") === "embedded" ? "embedded" : "floating");
  const setRailCompact = (compact: boolean) => {
    setRailCompactState(compact);
    localStorage.setItem("loop.rail", compact ? "compact" : "comfortable");
  };
  const setPhoneDisplay = (display: "floating" | "embedded") => {
    setPhoneDisplayState(display);
    localStorage.setItem("loop.phone-display", display);
  };
  const [tick, setTick] = useState(0);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [upd] = useUpdate();
  const [adb] = useAdb();
  const sma = useSmaEnv(adb?.phase);
  useEffect(() => { loop.smaSpecs().then(setSmaSpecs).catch(() => {}); }, []);
  useEffect(() => {
    loop.adbCheck().then((s) => {
      if (s.phase === "missing") {
        loop.adbInstall().catch(() => {});
      }
    }).catch(() => {});
  }, []);
  const adbBad = !!adb && (adb.phase === "missing" || adb.phase === "error");
  const chat = useChat();
  const chatDot = chat.unread.length > 0 || Object.keys(chat.pending).length > 0;
  // Show the dialog once per version when the background check finds one.
  const [updSeen, setUpdSeen] = useState<string | null>(() => sessionStorage.getItem("loop-upd-seen"));
  const [updOpen, setUpdOpen] = useState(false);
  useEffect(() => {
    if (upd?.phase === "available" && upd.version && upd.version !== updSeen) setUpdOpen(true);
  }, [upd?.phase, upd?.version]);
  const closeUpd = () => { setUpdOpen(false); if (upd?.version) { sessionStorage.setItem("loop-upd-seen", upd.version); setUpdSeen(upd.version); } };
  const [spaces, setSpaces] = useState<{ catalog: SpaceDef[]; installed: string[] }>({ catalog: [], installed: [] });
  useEffect(() => { spaceCatalog().then(setSpaces).catch(e => setToast({ msg: String(e), err: true })); }, []);

  // The skills the user saved are called by their names everywhere (not `mine.t…`).
  const [, setNames] = useState(0);
  const lastNames = React.useRef(0);
  const refresh = useCallback(() => {
    const now = Date.now();
    if (now - lastNames.current > 60000) {
      lastNames.current = now;
      loop.skillTitles().then((l) => { if (setSkillNames(l)) setNames((n) => n + 1); }).catch(() => {});
    }
    const version = ++request.current;
    loop.scheduledPosts().then(list => { if (version===request.current) setScheduled(list); }).catch(e => setToast({msg:"排期读取失败 · "+String(e),err:true}));
    loop.phones().then(list => { if (version === request.current) setPhones(list); }).catch(() => {});
    loop.takeoverState().then(list => { if (version === request.current) setTaken(list); }).catch(() => {});
    loop.today().then(data => {
      if (version === request.current) { setToday(data); setLoadError(""); setTick(t => t + 1); }
    }).catch(e => { if (version === request.current) setLoadError(String(e)); });
  }, []);
  useEffect(() => {
    refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onChanged(() => {
      if (!timer && !document.hidden) timer = setTimeout(() => { timer = undefined; refresh(); }, 160);
    }, 30000);
    const resume = () => { if (!document.hidden) refresh(); };
    document.addEventListener("visibilitychange", resume);
    return () => { stop(); clearTimeout(timer); document.removeEventListener("visibilitychange", resume); };

  }, [refresh]);
  // Resolve the initial route before mounting workspace chrome or a pinned phone dock.
  const {data:initialWeb}=useBrowser(tick,nav.page==="today"&&today?.accounts.length===0);
  const setup = nav.page === "first" || (nav.page === "today" && !!today &&
    today.accounts.length === 0 && !initialWeb?.bindings.some(b=>b.standalone) && !participation(today).total);
  const loading = nav.page === "today" && !today && !loadError;
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3400);
    return () => clearTimeout(t);
  }, [toast]);
  const navigate = (next: Nav) => {
    setChatOpen(false);
    setPeek(false);
    if (next.page === "apps" || next.page === "acct" || next.page === "phones") {
      const mode = next.page;
      const prev = { ...selection };
      if (next.phoneId) { prev.phone = next.phoneId; prev.account = undefined; }
      if (next.accountId) prev.account = next.accountId;
      const selected = related(mode, next.id, prev, today?.accounts ?? [], phones);
      setSelection(selected);
      setView(mode);
      localStorage.setItem("loop.view", mode);
    }
    setNav(next);
  };
  const openChatDrawer = async (context?: Discussion) => {
    if (context) {
      if(context.key.startsWith("cycle:")){
        const id=context.key.slice(6);
        const work=today?.cycle?.work.find(w=>w.id===id);
        if(work){
          try{
            const linked=await cycle.act(work,"topic");
            context={...context,threadId:linked.threadId};
            refresh();
          }catch(e){setToast({msg:String(e),err:true});refresh();return}
        }
      }
      discuss(context);
      if (context.key.startsWith("guided:") || context.key.startsWith("cycle:") || context.key.startsWith("account:") || context.key.startsWith("post:") || context.key.startsWith("ops.")) {
        navigate({ page: "chat" });
        return;
      }
    }
    if (nav.page !== "chat") setChatOpen(true);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-loop-composer]")?.focus());
  };
  useEffect(() => {
    const target = nav.focus && document.getElementById(nav.focus);
    if (target) {
      for (let el=target.parentElement;el;el=el.parentElement) if(el instanceof HTMLDetailsElement)el.open=true;
      target.scrollIntoView({block:"center"});
      target.focus({preventScroll:true});
    }
    else document.querySelector(".main")?.scrollTo(0,0);
  }, [nav]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (setup || loading) return;
      // Esc goes to the phone (返回) while typing into a taken-over phone.
      if (e.key === "Escape" && !(e.target as HTMLElement)?.closest?.("textarea[aria-label='输入到手机']")) {
        setPip(null);
        setTrace(null);
        setChatOpen(false);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="n" && !document.querySelector("dialog[open], .sheet2")) {
        e.preventDefault();setSheet({kind:"quick"});
      }
      if ((e.ctrlKey || e.metaKey) && ["j","k"].includes(e.key.toLowerCase()) && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        openChatDrawer();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [nav.page, setup, loading]);
  useEffect(() => localStorage.setItem("loop-theme", theme), [theme]);

  const counts = today && participation(today);
  const [badges, setBadges] = useState<Record<string, number>>({});
  const ctx: Ctx = {
    openMemory: (accountId,seed)=>setSheet({kind:"memory",accountId,seed}),
    spaceBadge: (id, count) => setBadges(prev => prev[id] === count ? prev : {...prev, [id]: count}),
    scheduled,
    installed:spaces.installed,store:()=>setSheet({kind:'spaces'}),
    go: n => {
      if (n.page !== "space") return navigate(n);
      const id = n.id ?? spaces.installed[0];
      if (id && spaces.installed.includes(id)) navigate({ ...n, id });
      else setSheet({ kind: "spaces" });
    },
    // A phone already shown big on this page flashes instead of opening a second mirror.
    pip: (id: string) => { if (!flashStage(id)) setPip(id); },
    trace: setTrace,
    toast: (msg, err) => setToast({ msg, err }),
    today,
    phones: phones.map(p => ({...p, needsYou: counts?.phones.get(p.id) ?? 0})),
    taken,
    refresh,
    newTask: (skill, newKind) => {
      if (newKind === "pub" && spaces.installed.includes("broadcast")) navigate({page:"space", id:"broadcast",tab:"compose"});
      else setSheet({ kind: "new", skill, newKind });
    },
    addPhone: () => setSheet({ kind: "phone" }),
    addAccount: (phoneId,browserPlatform) => setSheet({ kind: "account", phoneId, browserPlatform }),
    files: (phoneId, options) => setSheet({ kind: "files", phoneId, options }),
    adb: () => setSheet({ kind: "adb" }),
    sma,
    openSma: () => setSheet({ kind: "sma" }),
    openChat: openChatDrawer,
    theme,
    setTheme,
    railCompact,
    setRailCompact,
    phoneDisplay,
    setPhoneDisplay,
  };
  const mySpaces = spaces.installed.map((id) => spaces.catalog.find((c) => c.id === id)).filter(Boolean) as SpaceDef[];
  const curSpace = nav.page === "space" ? mySpaces.find((c) => c.id === nav.id) : undefined;
  const needCount = counts?.total ?? 0;
  const embeddedPhone = phoneDisplay === "embedded" && !!pip;
  const hideDock = embeddedPhone || (!pinned && !peek);
  const toggleDock = () => {
    if (pinned) pinDock(false);
    setPeek(hideDock);
  };
  const fullScreenChat = nav.page === "chat";
  const approval=useApproval(ctx.toast);
  const card=approval?.cur;
  // On the first turn the host has already assigned a thread id, but the UI
  // only knows the stream key until the reply finishes.
  const stream=card?.preview?.streamKey;
  const inThread=card?.threadId===chat.sel || (stream && pendingIn(chat.sel).includes(chat.pending[stream]));
  const review=approval && card?.kind==="plan" && inThread && !setup && !loading && (fullScreenChat || chatOpen)
    ? approval : null;
  const acct = useAccount();
  const settingsWarning = [adbBad && "没有 adb，连不上手机", acct?.outOfCredits && "Loop 官方积分不足"].filter(Boolean).join("\n");
  const [webAlerts,setWebAlerts]=useState<string[]>([]);
  const previousAlerts=React.useRef<string[]>([]);
  useEffect(()=>{
    let live=true;
    browser<string[]>({op:"alerts"}).then(messages=>{
      if(!live)return;
      const fresh=messages.find(s=>!previousAlerts.current.includes(s));
      if(fresh)setToast({msg:fresh,err:true});
      previousAlerts.current=messages;
      setWebAlerts(messages);
    }).catch(()=>{});
    return ()=>{live=false};
  },[tick]);
  const items: [Nav["page"], string][] = [["today", "今天"], ["chat", "对话"], ["acct", views.acct]];
  const dockLabel = `${hideDock ? "展开手机" : "收起手机"} · ${phones.length}`;

  return (
    <div className={`loop ${theme} ${railCompact ? "rail-compact" : ""}`} data-page={setup ? "first" : nav.page}>
      {loading ? <main aria-busy="true" /> : setup ? (
        <main className="setup"><FirstRun ctx={ctx} dragWindow={dragWindow} /></main>
      ) : <>
      <div className="tb" onMouseDown={dragWindow}>
        <div className="logo"><Logo size={20} />Loop</div>
        <TopCommandBar
          today={today}
          phones={phones}
          needCount={needCount}
          onOpenChat={() => openChatDrawer()}
          onProgress={()=>navigate({page:"today",focus:"progress"})}
          onGoToday={() => navigate({ page: "today", focus: "participate" })}
          onOpenPhone={(id) => setPip(id)}
          onTrace={setTrace}
        />
        <button className="tbb teach-entry" title="示范给它看" onClick={()=>setSheet({kind:"teach"})}><Icon name="play" size={14}/><span className="tb-label">示范给它看</span></button>
        <button className="btn pri quick-entry" title="交代一件事" onClick={()=>setSheet({kind:"quick"})}><Icon name="plus" size={15}/><span className="tb-label">交代一件事</span><span className="kbd">Ctrl N</span></button>
        <TransferChip ctx={ctx} />
        {webAlerts.length>0 && <button className="tbb warn" title={webAlerts.join("\n")} onClick={()=>navigate({page:"phones",tab:"browser"})}>
          <Icon name="warning" size={14}/>浏览器提醒 · {webAlerts.length}
        </button>}
        <button className="tbb dock-trigger" title={dockLabel} aria-expanded={!hideDock} onClick={toggleDock}>
          <RailIcon k="phones" size={16}/><span className="tb-label">{dockLabel}</span>
        </button>
        {acct?.outOfCredits && <button className="tbb warn" title="用 Loop 官方的模型调用被拒绝了" onClick={() => navigate({ page: "settings", tab: "billing" })}>积分不足 · 去充值</button>}
        {upd && ["available", "downloading", "ready"].includes(upd.phase) && (
          <button className="tbb" title="新版本" onClick={() => setUpdOpen(true)}>
            <span className="pd ok" />{upd.phase === "available" ? `新版本 ${upd.version}` : upd.phase === "downloading" ? <>下载中 {upd.progress != null ? `${Math.round(upd.progress * 100)}%` : ""}<span className="tb-prog"><i style={{ width: `${(upd.progress ?? 0) * 100}%` }} /></span></> : "空闲时更新"}
          </button>
        )}
        <button className="tbb theme-trigger" title="主题" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
          <svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.4" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M7 1.6a5.4 5.4 0 0 1 0 10.8z" fill="currentColor" /></svg>
        </button>
      </div>
      <div className={`frame ${hideDock ? "nodock" : ""} ${fullScreenChat ? "chat-mode" : ""} ${embeddedPhone ? "embedded-phone" : ""}`}>
        <nav className="rail">
          {items.map(([p, label]) => (
            <button key={p} title={label} className={`it ${(nav.page === p || (p === "acct" && nav.page === view)) ? "on" : ""}`} onClick={() => navigate({ page: p })}>
              <RailIcon k={p} />
              {label}
              {p === "today" && needCount > 0 && <span className="badge">{needCount}</span>}
              {p === "chat" && chatDot && nav.page !== "chat" && <span className="rdot" title={chat.unread.length ? "Loop 回复了" : "Loop 在想…"} />}
            </button>
          ))}
          <div className="sep" />
          <div className="slb">空间</div>
          {mySpaces.map((sp) => (
            <button key={sp.id} title={sp.name} className={`it ${nav.page === "space" && nav.id === sp.id ? "on" : ""}`} onClick={() => navigate({ page: "space", id: sp.id })}>
              <span className="sq" style={{ background: `color-mix(in srgb, ${sp.color} 18%, transparent)`, color: sp.color }}>
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" >{sp.iconPath ? <path d={sp.iconPath} /> : <circle cx="10" cy="10" r="5" />}</svg>
              </span>
              {sp.short}
              {!!badges[sp.id] && <span className="badge">{badges[sp.id]}</span>}
            </button>
          ))}
          <button className="it addsp" title="添加空间" onClick={() => setSheet({ kind: "spaces" })}><Icon name="plus" size={21}/></button>
          <div className="grow" />
          <button className={sheet?.kind==="memory"?"it on":"it"} title="记忆" onClick={()=>ctx.openMemory()}><Icon name="database" size={22}/>记忆</button>
          <button className={`it ${nav.page === "settings" ? "on" : ""}`} onClick={() => navigate({ page: "settings" })}><Icon name="settings" size={22} />设置
            {settingsWarning && <span className="rdot" title={settingsWarning} />}
          </button>
        </nav>
        <main className="main">
          {loadError && <div role="alert" className="load-warning">{today ? "Loop 暂时没有刷新成功，先显示上次结果。" : "Loop 暂时还没拿到今天的结果。"} <button className="btn sm" onClick={refresh}>重试</button><details><summary>查看原因</summary><code>{loadError}</code></details></div>}
          {nav.page === "today" && <Today ctx={ctx} data={today} tick={tick} records={nav.focus === "progress"} />}
          {nav.page === view && <Management key={view} view={view} selected={selection} nav={nav} ctx={ctx} tick={tick}/>}
          {nav.page === "chat" && <Chat ctx={ctx} data={today} tick={tick} review={review} />}
          {nav.page === "settings" && <Settings ctx={ctx} nav={nav} />}
          {nav.page === "space" && curSpace && <SpaceHost key={curSpace.id+(nav.tab?.startsWith("seed:")?nav.tab:nav.chatDraft?.id??"")} id={curSpace.id} chatDraft={nav.chatDraft} ctx={ctx} accounts={today?.accounts ?? []} tab={nav.tab} tick={tick} />}
        </main>
        {embeddedPhone && pip && <Pip ctx={ctx} phoneId={pip} embedded onClose={() => setPip(null)} />}
        {chatOpen && nav.page !== "chat" && (
          <>
            <div className="chat-veil" onClick={() => setChatOpen(false)} />
            <aside className="chat-drawer">
              <div className="chat-drawer-head"><b>和 Loop 讨论</b><button className="btn sm gh" onClick={()=>navigate({page:"chat"})}>展开对话</button><button className="ibtn" onClick={() => setChatOpen(false)} aria-label="关闭对话"><Icon name="close" size={17} /></button></div>
              <div className="chat-drawer-chat"><Chat ctx={ctx} data={today} tick={tick} review={review} /></div>
            </aside>
          </>
        )}
        {!hideDock && (
          <aside className="dock">
            <button className="btn sm dock-pin" aria-pressed={pinned} title={pinned?"取消固定，切换页面时收起":"固定手机栏，切换页面时保持展开"}
              onClick={()=>{setPeek(true);pinDock(!pinned)}}>{pinned ? "取消固定" : "固定"}</button>
            {ctx.phones.map((p, i) => {
              const need = p.needsYou > 0 || taken.includes(p.id);
              return (
                <div key={p.id} className="dock-phone">
                <button className={`ph ${pip === p.id ? "on" : ""} ${need ? "need" : ""} ${p.waitingBack ? "lost" : ""}`} onClick={() => ctx.pip(p.id)} title={p.name}>
                  <div className="mini"><Screen serial={p.serial} thumb={3000} /></div>
                  <span className="st2" />
                  <span className="lbl"><b>{String.fromCharCode(65 + i)}</b></span>
                </button>
                </div>
              );
            })}
            <button className="ph add" onClick={ctx.addPhone} title="添加一部手机"><div className="mini"><Icon name="plus" size={20}/></div><span className="lbl">添加</span></button>
          </aside>
        )}
      </div>
      </>}
      {!setup && pip && !embeddedPhone && <Pip ctx={ctx} phoneId={pip} onClose={() => setPip(null)} />}
      <TeachPanel ctx={ctx} />
      {trace && (
        <>
          <div className="veil" onClick={() => setTrace(null)} />
          <Trace ctx={ctx} runId={trace} onClose={() => setTrace(null)} />
        </>
      )}
      {sheet?.kind==="memory" && <MemorySheet accounts={today?.accounts??[]} start={sheet.seed || sheet.accountId ? "refs":"user"} accountId={sheet.accountId} seed={sheet.seed} toast={ctx.toast} onClose={()=>{setSheet(null);refresh();}}/>}
      {sheet?.kind === "new" && <NewTask ctx={ctx} kind={sheet.newKind} skill={sheet.skill} onClose={() => setSheet(null)} />}
      {sheet?.kind === "sma" && <SmaEnvSheet ctx={ctx} onClose={() => setSheet(null)} />}
      {sheet?.kind === "adb" && <AdbSheet onClose={() => setSheet(null)} onToast={(msg, err) => setToast({ msg, err })} />}
      {sheet?.kind === "files" && <FilesSheet ctx={ctx} phoneId={sheet.phoneId} options={sheet.options} onClose={() => setSheet(null)} />}
      {(sheet?.kind==="quick" || sheet?.kind==="teach") && <QuickSheet ctx={ctx} close={()=>setSheet(null)} teach={sheet.kind==="teach"}/>}
      {sheet?.kind === "phone" && <AddPhone ctx={ctx} onClose={() => setSheet(null)} />}
      {sheet?.kind === "account" && <AddAccount ctx={ctx} phoneId={sheet.phoneId} browserPlatform={sheet.browserPlatform} onClose={() => setSheet(null)} />}
      {sheet?.kind === "spaces" && <SpaceStore ctx={ctx} catalog={spaces.catalog} installed={spaces.installed} onChange={(l) => { setSpaces({ ...spaces, installed: l }); if (nav.page === "space" && !l.includes(nav.id ?? "")) setNav({ page: "today" }); }} onClose={() => setSheet(null)} />}
      {!setup && !loading && updOpen && upd && upd.version && <UpdateDialog s={upd} onClose={closeUpd} />}
      {approval && !review && <ApprovalDock request={approval} />}
      {toast && <div className={`toast ${toast.err ? "err" : ""}`}><Icon name={toast.err ? "warning" : "check"} size={15}/>{toast.msg}</div>}
    </div>
  );
}
