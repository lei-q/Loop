import { TeachPanel, useTeach } from "./ui/Teach";
import {blocked} from "./ui/DeviceHealth";
import { ViewState } from "../../spaces/sdk";
import { useNavigation, isManagement } from "./navigation";
import "./journeys.css";
import { MemorySheet } from "./ui/MemorySheet";
import { cycle } from "./cycle";
import { useHosting, stopHosting } from "../../spaces/business/hosting";
import { SpaceHost, spaceCatalog } from "./SpaceHost";
import { useCreativeReader } from "./creativeBridge";
import { useActiveMeeting } from "./meetingBridge";
import React, { useCallback, useEffect, useState } from "react";
import "./loop.css";
import "./operations.css";
import "./workspace.css";
import "./brief.css";
import "./setup.css";
import "./conversation.css";
import { participation, related, views, type View, type Selection, type Discussion } from "./operations";
import { Management } from "./pages/Management";
import { dragWindow, WindowControls } from "./ui/WindowControls";
import { listen as listenDevice } from "./transport";
import { loop, onChanged, PhoneView, setSkillNames, setSmaSpecs, SpaceDef, TodayView } from "./api";
import { Pip } from "./ui/PhoneWindow";
import { Trace } from "./ui/Trace";
import { Today } from "./pages/Today";

import { Chat } from "./pages/Chat";
import { Settings } from "./pages/Settings";
import {clearMissingEdits} from "./useEditBuffer";
import { AccountEntry, AccountSheet, refreshAccount, useAccount } from "./ui/Account";
import { FirstRun } from "./pages/FirstRun";
import { Screen } from "./ui/Screen";
import { Canvas } from "./desktop/Canvas";
import { flashStage } from "./ui/stage";
import { FilesSheet, TransferChip, FileBridge, FilesButton } from "./ui/Files";
import { discuss, select, pendingIn, useChat } from "./pages/chatStore";
import { NewKind, NewTask } from "./ui/NewTask";
import { AddAccount, AddPhone } from "./ui/AddSheets";
import { SpaceStore } from "./pages/SpaceStore";
import { UpdateDialog, useUpdate } from "./ui/Update";
import { SmaEnvSheet, useSmaEnv } from "./ui/SmaEnv";
import { AdbSheet, useAdb } from "./ui/Adb";
import { ApprovalDock, useApproval } from "./ui/Approval";
import { TopCommandBar, useTopActivity } from "./ui/TopCommandBar";
import { useLogoMood } from "./ui/useLogoMood";
import { useSounds } from "./sounds/useSounds";
import { CodexRuntime } from "./ui/CodexRuntime";
import { Icon, type IconName } from "./ui/icons";
import { userFacingError } from "./ui/userFacing";
import { DeveloperDetails } from "./ui/developerMode";

import {browser,useBrowser} from "./browser";
export type TaskTarget = {kind:"run"|"job"|"schedule"|"work"|"content"; id:string; item?:import("./api").CalItem};
export type Nav = { reviewResult?: "done" | "failed"; task?:TaskTarget; workIds?:string[]; workId?:string; draftId?:string; sourceAccountId?:string; sourceRevision?:number; chatDraft?: NonNullable<import("../../spaces/sdk").SpaceProps["adapt"]>["chatDraft"]; page: "today" | "browser" | "apps" | "acct" | "chat" | "phones" | "settings" | "first" | "dev" | "space"; id?: string; tab?: string; phoneId?: string; accountId?: string; focus?: string };

export interface FilesOptions {
  preview?: boolean;
  mode?: "home"|"recent"|"inbox"|"album"|"history"|"qr"|"send"|"favorites";
  paths?: string[];
}
type SheetState = { kind:"memory"; accountId?:string; seed?:string; accountView?:boolean } | { kind: "sma" } | { kind: "adb" } | { kind: "files"; phoneId: string; options?: FilesOptions } | { kind: "new"; newKind?: NewKind; skill?: string } | { kind: "phone" } | { kind: "account"; phoneId?: string; browserPlatform?:string } | { kind: "spaces"; resume?:Nav } | null;

export interface Ctx {
  spaceBadge?: (id: string, count: number) => void;
  scheduled: Awaited<ReturnType<typeof loop.scheduledPosts>>;
  installed:string[];
  store:()=>void;
  go: (n: Nav) => void;
  nav: Nav;
  back?: () => void;
  browser: ReturnType<typeof useBrowser>;
  identities: {id:string; handle:string; platform:string; standalone?:boolean; valid:boolean}[];
  businessCount?:number;
  openLoopAccount: () => void;
  pip: (phoneId: string, onReturn?: () => void) => void;
  trace: (runId: string) => void;
  toast: (msg: string, err?: boolean) => void;
  phones: PhoneView[];
  taken: string[];
  remoteControl:Record<string,string>;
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
  openMemory: (accountId?:string,seed?:string,accountView?:boolean)=>void;
  openChat: (context?: Discussion, mode?:"drawer"|"full") => void;
  theme: "dark" | "light";
  setTheme: (theme: "dark" | "light") => void;
  railCompact: boolean;
  setRailCompact: (compact: boolean) => void;
  phoneDisplay: "floating" | "embedded";
  setPhoneDisplay: (display: "floating" | "embedded") => void;
}

const railIcons: Record<string, IconName> = { today: "today", acct: "account", chat: "chat", apps: "apps", phones: "phone", browser:"browser" };
const RailIcon = ({ k, size = 23 }: { k: string; size?: number }) => <Icon name={railIcons[k] ?? "spark"} size={size} />;

export default function LoopApp() {
  const routes=useNavigation();
  const nav=routes.current.nav;
  const drawerTrigger=React.useRef<HTMLElement|null>(null);
  const closeChat=()=>{
    setChatOpen(false);
    drawerTrigger.current?.focus({preventScroll:true});
  };
  const [chatOpen, setChatOpen] = useState(false);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("loop-chat-drawer", {
      detail: { open: chatOpen && nav.page !== "chat", page: nav.page, spaceId: nav.id },
    }));
  }, [chatOpen, nav.page, nav.id]);
  const [view, setView] = useState<View>(() => {
    const last = localStorage.getItem("loop.view");
    return last === "phones" || last === "apps" || last === "browser" ? last : "acct";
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
  useSounds(phones);
  const [scheduled,setScheduled] = useState<Ctx["scheduled"]>([]);
  const [remoteControl,setRemoteControl]=useState<Record<string,string>>({});
  const teaching = useTeach().phoneId;
  const [taken, setTaken] = useState<string[]>([]);
  const [today, setToday] = useState<TodayView | null>(null);
  const returnFromPip = React.useRef<(() => void) | undefined>(undefined);
  const [pip, setPip] = useState<string | null>(null);
  const [pipReveal,revealPhone] = useState(0);
  const [canvasActive,setCanvasActive] = useState(false);
  const showPhone = (id:string) => {setPip(id);revealPhone(n=>n+1);};
  const [trace, setTrace] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; err?: boolean } | null>(null);
  const notify = React.useCallback((msg: string, err = false) => {
    setToast({ msg: err ? userFacingError(msg) : msg, err });
  }, []);
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("loop-theme") as any) ?? "dark");
  const [railCompact, setRailCompactState] = useState(() => localStorage.getItem("loop.rail") === "compact");
  const [spaceMenuOpen, setSpaceMenuOpen] = useState(false);
  const [spaceQuery, setSpaceQuery] = useState("");
  const spaceMenuRef = React.useRef<HTMLDivElement | null>(null);
  const [phoneDisplay, setPhoneDisplayState] = useState<"floating" | "embedded">(() => localStorage.getItem("loop.phone-display") === "embedded" ? "embedded" : "floating");
  const floatingPhone = phoneDisplay === "floating" && !!pip;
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
  const [loginOpen, setLoginOpen] = useState(false);
  const acct = useAccount();
  useEffect(() => {
    if (acct?.loggedIn) localStorage.setItem("loop-has-account", "1");
  }, [acct?.loggedIn]);
  useEffect(() => {
    const sync = () => { if (!document.hidden) void refreshAccount(); };
    const timer = setInterval(sync, 30000);
    document.addEventListener("visibilitychange", sync);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", sync); };
  }, []);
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
  useEffect(() => { spaceCatalog().then(setSpaces).catch(e => notify(String(e), true)); }, [notify]);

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
    loop.scheduledPosts().then(list => { if (version===request.current) setScheduled(list); }).catch(() => notify("排期读取失败", true));
    loop.phones().then(list => { if (version === request.current) setPhones(list); }).catch(() => {});
    Promise.all([loop.takeoverState(),loop.takeoverHolders().catch(()=>[])]).then(([list,holders])=>{
      if(version!==request.current)return;
      const other:Record<string,string>={};
      for(const id of list){
        const owner=holders.find(h=>h.phoneId===id)?.client;
        if(owner?.id!=="desktop")other[id]=owner?.name||"等待同步";
      }
      setRemoteControl(other);
      setTaken(list);
    }).catch(()=>{});
    loop.today().then(data => {
      if (version === request.current) {
        if(clearMissingEdits("review.",data.drafts.map(d=>d.id)))setToast({msg:"原回复已处理或移除，未发送旧稿"});
        setToday(data); setLoadError(""); setTick(t => t + 1);
      }
    }).catch(e => { if (version === request.current) setLoadError(String(e)); });
  }, []);
  useEffect(() => {
    refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onChanged(() => {
      if (!timer && (!document.hidden || floatingPhone || canvasActive)) timer = setTimeout(() => { timer = undefined; refresh(); }, 160);
    }, 30000);
    const resume = () => { if (!document.hidden) refresh(); };
    document.addEventListener("visibilitychange", resume);
    return () => { stop(); clearTimeout(timer); document.removeEventListener("visibilitychange", resume); };

  }, [refresh, floatingPhone, canvasActive]);
  useEffect(()=>{
    const un=listenDevice<{kind:string;phoneId:string}[]>("loop://changed",({payload})=>{
      if(!Array.isArray(payload))return;
      const phones=new Set(payload.filter(e=>e.kind==="notice").map(e=>e.phoneId));
      for(const phoneId of phones){
        void loop.deviceEvents({phoneId,kind:"business.lead"}).then(({items})=>{
          const lead=items[0];
          const key="loop.business.lead."+phoneId;
          if(!lead||lead.kind!=="business.lead"||Date.now()-lead.at>60_000||Number(localStorage.getItem(key))>=lead.seq)return;
          localStorage.setItem(key,String(lead.seq));
          setToast({msg:"可能有新的商务咨询，请在「今天」查看并核对原应用"});
        }).catch(()=>{});
      }
    });
    return ()=>{void un.then(off=>off())};
  },[]);
  // Resolve the initial route before mounting workspace chrome or a pinned phone dock.
  const web=useBrowser(tick,true,routes.current.key);
  const [skipped,skip]=useState(()=>localStorage.getItem("loop.setup.skipped")==="1");
  const empty=nav.page==="today" && !!today && !today.accounts.length && !participation(today,web.data?.work).total;
  const setup=nav.page==="first" || (empty && !skipped && !!web.data && !web.data.bindings.some(b=>b.standalone));
  const loading=nav.page==="today" && ((!today && !loadError) || (empty && !skipped && !web.data && !web.error));
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3400);
    return () => clearTimeout(t);
  }, [toast]);
  const closePip=()=>{
    if(pip&&taken.includes(pip)&&!remoteControl[pip])setToast({msg:"画面已关闭，你仍在接管 "+(phones.find(p=>p.id===pip)?.name??pip)+"。完成后请在顶栏交还。"});
    setPip(null);
    const back=returnFromPip.current;
    returnFromPip.current=undefined;
    back?.();
  };
  const meeting=useActiveMeeting();
  const hostedChat=useHosting();
  const navigate = (target:Nav, intent:"link"|"rail"|"back"|"reset"="link") => {
    if (document.querySelector(".main [data-recording-busy]")) {
      setToast({msg:"请先暂停录制或完成当前操作，再离开录制空间。"});
      return;
    }
    if(setup && target.page!=="first"){
      skip(true);
      localStorage.setItem("loop.setup.skipped","1");
      intent="reset";
    }
    const label=isManagement(nav.page) ? views[nav.page] :
      nav.page==="space" ? spaces.catalog.find(s=>s.id===nav.id)?.short :
      nav.page==="today" ? nav.focus==="progress"?"任务与记录":"今天" : nav.page==="settings"?"设置":"对话";
    const detail=(document.querySelector(".main .ops-lens-tabs .on")??document.querySelector(".main .tabs .on, .main .space-nav [aria-current=page], .main .set-nav [aria-current=page], .main #progress .seg .on"))?.textContent;
    if(target.draftId)target={...target,focus:"draft-"+target.draftId};
    const normalized:Nav=target.page==="phones" && target.tab==="browser" ? {...target,page:"browser",id:undefined,tab:undefined} : target;
    if(nav.page==="chat")routes.current.selected=chat.sel;
    if(intent==="back"&&routes.back){
      const {row,selected,nav:source}=routes.back;
      if(source.page==="chat"&&selected&&selected!==chat.sel)select(selected);
      if(row&&today&&(source.page==="acct"||source.page==="today"&&source.focus!=="progress")
        && ![...today.asks,...today.drafts].some(item=>item.id===row))setToast({msg:"该项已处理或移除，已返回原列表"});
    }
    const next=routes.open(normalized,[label,detail].filter(Boolean).join(" / "),intent);
    setChatOpen(false);
    setPeek(false);
    if (isManagement(next.page)) {
      const mode = next.page;
      const prev = { ...selection };
      if (next.phoneId) { prev.phone = next.phoneId; prev.account = undefined; }
      if (next.accountId) prev.account = next.accountId;
      const selected = related(mode, next.id, prev, today?.accounts ?? [], phones);
      setSelection(selected);
      setView(mode);
      localStorage.setItem("loop.view", mode);
    }

  };
  const openChatDrawer = async (context?: Discussion,mode:"drawer"|"full"="drawer") => {
    if(!chatOpen)drawerTrigger.current=document.activeElement as HTMLElement;
    if (context) {
      if(context.key.startsWith("cycle:")){
        const id=context.key.slice(6);
        const work=today?.cycle?.work.find(w=>w.id===id);
        if(work){
          try{
            const linked=await cycle.act(work,"topic");
            context={...context,threadId:linked.threadId};
            refresh();
          }catch(e){notify(String(e),true);refresh();return}
        }
      }
      discuss(context);

    }
    if(nav.page!=="chat"&&mode==="full")navigate({page:"chat"});
    else if(nav.page!=="chat")setChatOpen(true);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-loop-composer]")?.focus());
  };
  useCreativeReader(openChatDrawer, refresh);
  const back=routes.back ? ()=>navigate(routes.back!.nav,"back") : undefined;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (setup || loading || loginOpen) return;
      // Esc goes to the phone (返回) while typing into a taken-over phone.
      if (e.key === "Escape" && !(e.target as HTMLElement)?.closest?.("textarea[aria-label='输入到手机']")) {
        if (e.defaultPrevented || document.querySelector("dialog[open],.sheet2,.fx-panel,.apv,.space-menu")) return;
        if (trace) setTrace(null);
        else if (chatOpen) closeChat();
        else if (pip) closePip();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && ["j","k"].includes(e.key.toLowerCase()) && !document.querySelector("dialog[open],.sheet2,.fx-panel,.apv,.space-menu")) {
        e.preventDefault();
        openChatDrawer();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [nav.page, setup, loading, loginOpen,trace,chatOpen,pip,taken,phones,remoteControl]);
  useEffect(() => localStorage.setItem("loop-theme", theme), [theme]);

  const counts = today && participation(today,web.data?.work);
  const [badges, setBadges] = useState<Record<string, number>>({});
  const devices=React.useMemo(()=>phones.map(p=>p.id),[phones]);
  useEffect(()=>{
    if(nav.page!=="today"||!spaces.installed.includes("business"))return;
    let active=true;
    import("../../spaces/business/index").then(({waitingCount})=>{
      if(!active)return;
      const business=waitingCount(import.meta.env.DEV&&"__mockEmit" in window,devices);
      setBadges(prev=>prev.business===business?prev:{...prev,business});
    }).catch(()=>{}); // The optional space may not be available in this build.
    return ()=>{active=false};
  },[devices,nav.page,spaces.installed]);
  const ctx: Ctx = {
    nav,back,browser:web,businessCount:badges.business,
    identities:[
      ...(today?.accounts??[]).map(({id,handle,platform,status})=>({id,handle,platform,valid:!["bad","paused"].includes(status)})),
      ...(web.data?.bindings??[]).filter(b=>b.standalone).map(({id,handle,platform,valid})=>({id,handle,platform,valid,standalone:true})),
    ],
    openLoopAccount: () => setLoginOpen(true),
    openMemory: (accountId,seed,accountView)=>setSheet({kind:"memory",accountId,seed,accountView}),
    spaceBadge: (id, count) => setBadges(prev => prev[id] === count ? prev : {...prev, [id]: count}),
    scheduled,
    installed:spaces.installed,store:()=>setSheet({kind:'spaces'}),
    go: n => {
      if (n.page !== "space") return navigate(n);
      const id = n.id;
      if(!id||!spaces.catalog.some(s=>s.id===id)){setToast({msg:"该入口缺少可用的空间，请重新选择",err:true});setSheet({kind:"spaces"});return}
      if (id && spaces.installed.includes(id)) navigate({ ...n, id });
      else setSheet({kind:"spaces",resume:n});
    },
    // A phone already shown big on this page flashes instead of opening a second mirror.
    pip: (id: string, onReturn?:()=>void) => { if(onReturn) returnFromPip.current=onReturn; if (onReturn || !flashStage(id)) showPhone(id); },
    trace: setTrace,
    toast: notify,
    today,
    phones: phones.map(p => ({...p, needsYou: counts?.phones.get(p.id) ?? 0})),
    taken,remoteControl,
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
  const spaceMatches = mySpaces.filter((sp) => {
    const q = spaceQuery.trim().toLowerCase();
    return !q || `${sp.name} ${sp.short} ${sp.desc}`.toLowerCase().includes(q);
  });
  const needCount = counts?.total ?? 0;
  const embeddedPhone = phoneDisplay === "embedded" && !!pip;
  const hideDock = embeddedPhone || (!pinned && !peek);
  useEffect(() => {
    if (!spaceMenuOpen) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (!spaceMenuRef.current?.contains(event.target as Node)) setSpaceMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSpaceMenuOpen(false);
        setSpaceQuery("");
      }
    };
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [spaceMenuOpen]);
  const toggleDock = () => {
    if (pinned) pinDock(false);
    setPeek(hideDock);
  };
  const fullScreenChat = nav.page === "chat";
  const approval=useApproval(ctx.toast);
  const card=approval?.cur;
  const activity = useTopActivity(ctx, !!loadError, !setup && !loading);
  const mood = useLogoMood(today, web.data?.work, activity, Object.values(chat.pending), !!card);
  // On the first turn the host has already assigned a thread id, but the UI
  // only knows the stream key until the reply finishes.
  const stream=card?.preview?.streamKey;
  const inThread=card?.threadId===chat.sel || (stream && pendingIn(chat.sel).includes(chat.pending[stream]));
  const review=approval && inThread && !setup && !loading && (fullScreenChat || chatOpen)
    ? approval : null;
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
  const items: [Nav["page"], string][] = [["today", "今天"], ["chat", "对话"], [view, views[view]]];
  const dockLabel = `${hideDock ? "展开手机" : "收起手机"} · ${phones.length}`;

  return (
    <div className={`loop ${theme} ${railCompact ? "rail-compact" : ""}`} data-page={setup ? "first" : nav.page}>
      <WindowControls standalone={loading || setup} />
      {loading ? <main className="loop-starting" aria-busy="true" onMouseDown={dragWindow}>
        <span role="status">正在打开 Loop…</span>
        <button className="btn sm" onClick={()=>location.reload()}>重新加载</button>
      </main> : setup ? (
        <main className="setup"><FirstRun ctx={ctx} dragWindow={dragWindow} /></main>
      ) : <>
      <div className="tb" onMouseDown={dragWindow}>
        <div className="tb-start">
          <Canvas ctx={ctx} mood={mood} approval={card} stale={!!loadError} onActive={setCanvasActive}
            phone={pip} openPhone={showPhone} closePhone={closePip}/>
          <button className="tbb" title="问 Loop" onClick={() => openChatDrawer()}>
            问 Loop <span className="kbd">{navigator.platform.includes("Mac") ? "⌘" : "Ctrl+"}K</span>
          </button>
        </div>
        <TopCommandBar ctx={ctx} activity={activity} />
        <div className="tb-tools">
          {taken.filter(id=>id!==teaching).map(id=>remoteControl[id]?
            <button key={id} className="tbb" onClick={()=>ctx.pip(id)}>{phones.find(p=>p.id===id)?.name??id} · {remoteControl[id]}</button>:
            <button key={id} className="tbb warn" title={"交还 "+(phones.find(p=>p.id===id)?.name??id)} onClick={async()=>{
            try{await loop.takeover(id,false);refresh()}catch(e){notify(String(e),true)}
          }}>{phones.find(p=>p.id===id)?.name??id} · 交还</button>)}
          {hostedChat?.active&&<button className="tbb" title={hostedChat.screen.title+" · "+hostedChat.phase+" · 点击停止托管"} onClick={()=>stopHosting()}>
            <span className="pd ok"/>托管中 · 停止
          </button>}
          {meeting && <button className="tbb" title={meeting.title+" · 返回会议"} onClick={()=>navigate({page:"space",id:"meeting"})}>
            <span className={meeting.paused?"pd":"pd bad"}/>{meeting.paused?"会议暂停":"录音中"} {Math.floor(meeting.elapsed/60)}:{String(Math.floor(meeting.elapsed%60)).padStart(2,"0")}
          </button>}
          <TransferChip ctx={ctx} />
          {webAlerts.length>0 && <button className="tbb warn" aria-label={"浏览器提醒 · "+webAlerts.length} title={webAlerts.join("\n")} onClick={()=>navigate({page:"phones",tab:"browser"})}>
            <Icon name="warning" size={14}/><span className="tb-label">浏览器提醒 · {webAlerts.length}</span>
          </button>}
          <button className="tbb dock-trigger" title={dockLabel} aria-expanded={!hideDock} onClick={toggleDock}>
            <RailIcon k="phones" size={16}/><span className="tb-label">{dockLabel}</span>
          </button>
          <AccountEntry ctx={ctx} />
          {upd && ["available", "downloading", "ready"].includes(upd.phase) && (
            <button className="tbb" title="新版本" onClick={() => setUpdOpen(true)}>
              <span className="pd ok" />{upd.phase === "available" ? `新版本 ${upd.version}` : upd.phase === "downloading" ? <>下载中 {upd.progress != null ? `${Math.round(upd.progress * 100)}%` : ""}<span className="tb-prog"><i style={{ width: `${(upd.progress ?? 0) * 100}%` }} /></span></> : "空闲时更新"}
            </button>
          )}
          <button className="tbb theme-trigger" title="主题" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            <svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.4" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M7 1.6a5.4 5.4 0 0 1 0 10.8z" fill="currentColor" /></svg>
          </button>
        </div>
      </div>
      {nav.page !== "settings" && <CodexRuntime hint />}
      <div className={`frame ${hideDock ? "nodock" : ""} ${fullScreenChat ? "chat-mode" : ""} ${embeddedPhone ? "embedded-phone" : ""}`}>
        <nav className="rail">
          {items.map(([p, label]) => (
            <button key={p} title={label} className={`it ${(nav.page === p || (p === "acct" && nav.page === view)) ? "on" : ""}`} data-management={p===view||undefined} onClick={() => navigate({ page: p },"rail")}>
              <RailIcon k={p} />
              {label}
              {p === "today" && needCount > 0 && <span className="badge">{needCount}</span>}
              {p === "chat" && chatDot && nav.page !== "chat" && <span className="rdot" title={chat.unread.length ? "Loop 回复了" : "Loop 在想…"} />}
            </button>
          ))}
          <div className="sep" />
          <div className="space-rail-group" ref={spaceMenuRef}>
            <button className={`it space-menu-trigger ${spaceMenuOpen ? "on" : ""}`} title="切换空间" aria-label="切换空间" aria-haspopup="dialog" aria-expanded={spaceMenuOpen} onClick={() => setSpaceMenuOpen(open => !open)}>
              <Icon name="apps" size={22}/>
              <span>空间</span>
              <span className="space-total">{mySpaces.length}</span>
            </button>
            {curSpace && <button title={curSpace.name} className={`it current-space ${nav.page === "space" && nav.id === curSpace.id ? "on" : ""}`} aria-label={`当前空间 ${curSpace.name}`} aria-current={nav.page === "space" && nav.id === curSpace.id ? "page" : undefined} onClick={() => navigate({ page: "space", id: curSpace.id },"rail")}>
              <span className="sq" style={{ background: `color-mix(in srgb, ${curSpace.color} 18%, transparent)`, color: curSpace.color }}>
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" >{curSpace.iconPath ? <path d={curSpace.iconPath} /> : <circle cx="10" cy="10" r="5" />}</svg>
              </span>
              <span>{curSpace.short}</span>
              {!!badges[curSpace.id] && <span className="badge">{badges[curSpace.id]}</span>}
            </button>}
            {spaceMenuOpen && <div className="space-menu" role="dialog" aria-label="空间列表">
              <div className="space-menu-head">
                <div>
                  <strong>空间</strong>
                  <small>{mySpaces.length} 个已启用</small>
                </div>
                <button className="ibtn" title="关闭" aria-label="关闭空间列表" onClick={() => { setSpaceMenuOpen(false); setSpaceQuery(""); }}><Icon name="close" size={16}/></button>
              </div>
              {mySpaces.length > 5 && <label className="space-search"><Icon name="search" size={15}/><input autoFocus value={spaceQuery} onChange={event => setSpaceQuery(event.target.value)} placeholder="搜索空间" aria-label="搜索空间" /></label>}
              <div className="space-menu-list">
                {spaceMatches.length ? spaceMatches.map(sp => <button key={sp.id} className={`space-menu-item ${curSpace?.id === sp.id ? "on" : ""}`} aria-current={curSpace?.id === sp.id ? "page" : undefined} onClick={() => { setSpaceMenuOpen(false); setSpaceQuery(""); navigate({ page: "space", id: sp.id },"rail"); }}>
                  <span className="sq" style={{ background: `color-mix(in srgb, ${sp.color} 18%, transparent)`, color: sp.color }}>
                    <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" >{sp.iconPath ? <path d={sp.iconPath} /> : <circle cx="10" cy="10" r="5" />}</svg>
                  </span>
                  <span className="space-menu-copy"><b>{sp.name}</b><small>{sp.short}</small></span>
                  {!!badges[sp.id] && <span className="badge">{badges[sp.id]}</span>}
                  {curSpace?.id === sp.id && <span className="space-menu-current">当前</span>}
                </button>) : <p className="space-menu-empty">没有匹配的空间</p>}
              </div>
              <button className="space-menu-manage" onClick={() => { setSpaceMenuOpen(false); setSpaceQuery(""); setSheet({ kind: "spaces" }); }}><Icon name="apps" size={16}/>探索空间</button>
            </div>}
          </div>
          <div className="grow" />
          <button className="ibtn rail-resize" title={railCompact?"展开导航文字":"收起导航文字"} aria-label={railCompact?"展开导航文字":"收起导航文字"} aria-expanded={!railCompact} onClick={()=>ctx.setRailCompact(!railCompact)}>
            <Icon name="arrowLeft" size={17}/>
          </button>
          <FilesButton ctx={ctx} open={sheet?.kind==="files"}/>
          <button className={sheet?.kind==="memory"?"it on":"it"} title="记忆" onClick={()=>ctx.openMemory()}><Icon name="database" size={22}/>记忆</button>
          <button className={`it ${nav.page === "settings" ? "on" : ""}`} title="设置" onClick={() => navigate({ page: "settings" },"rail")}><Icon name="settings" size={22} />设置
            {settingsWarning && <span className="rdot" title={settingsWarning} />}
          </button>
        </nav>
        <div className="journey-frame">
          {back && <div className="return-line"><button className="plain" onClick={back}><Icon name="arrowLeft" size={16}/>返回 · {routes.back?.label}</button></div>}
        <ViewState.Provider value={routes.current.state}>
        <main className="main" key={routes.current.key}>
          {loadError && <div role="alert" className="load-warning">{today ? "Loop 暂时没有刷新成功，先显示上次结果。" : "Loop 暂时还没拿到今天的结果。"} <button className="btn sm" onClick={refresh}>重试</button><DeveloperDetails error={loadError} /></div>}
          {nav.page === "today" && <Today ctx={ctx} mood={mood} data={today} tick={tick} records={nav.focus === "progress"} />}
          {nav.page === view && <Management key={view} view={view} selected={selection} nav={nav} ctx={ctx} tick={tick}/>}
          {nav.page === "chat" && <Chat ctx={ctx} data={today} tick={tick} review={review} awaitingApproval={!!inThread} />}
          {nav.page === "settings" && <Settings ctx={ctx} nav={nav} />}
          {nav.page === "space" && curSpace && <SpaceHost key={curSpace.id+(nav.tab?.startsWith("seed:")?nav.tab:nav.chatDraft?.id??"")} id={curSpace.id} chatDraft={nav.chatDraft} ctx={ctx} accounts={today?.accounts ?? []} tab={nav.tab} tick={tick} />}
        </main>
        </ViewState.Provider>
        </div>
        {embeddedPhone && pip && <Pip ctx={ctx} phoneId={pip} embedded onClose={closePip} />}
        {chatOpen && nav.page !== "chat" && (
          <>
            <div className="chat-veil" onClick={closeChat} />
            <aside className="chat-drawer">
              <div className="chat-drawer-head"><b>和 Loop 讨论</b><button className="btn sm gh" onClick={()=>navigate({page:"chat"})}>展开对话</button><button className="ibtn" onClick={closeChat} aria-label="关闭对话"><Icon name="close" size={17} /></button></div>
              <div className="chat-drawer-chat"><Chat drawer ctx={ctx} data={today} tick={tick} review={review} awaitingApproval={!!inThread} /></div>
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
                <div key={p.id} data-file-target={p.id} className="dock-phone">
                <button className={`ph ${pip === p.id ? "on" : ""} ${need ? "need" : ""} ${p.waitingBack ? "lost" : ""}`} onClick={() => ctx.pip(p.id)} title={p.name}>
                  <div className="mini">{!blocked(p)&&<Screen serial={p.serial} thumb={3000} />}</div>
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
      {!setup && <TeachPanel ctx={ctx} />}
      {!setup && pip && !embeddedPhone && <Pip ctx={ctx} phoneId={pip} reveal={pipReveal} onClose={closePip} />}
      {trace && (
        <>
          <div className="veil" onClick={() => setTrace(null)} />
          <Trace ctx={ctx} runId={trace} onClose={() => setTrace(null)} />
        </>
      )}
      {sheet?.kind==="memory" && <MemorySheet accounts={today?.accounts??[]} asks={today?.asks} start={sheet.accountView ? "account" : sheet.seed || sheet.accountId ? "refs":"user"} accountId={sheet.accountId} seed={sheet.seed} toast={ctx.toast} onClose={()=>{setSheet(null);refresh();}}/>}
      {sheet?.kind === "new" && <NewTask ctx={ctx} kind={sheet.newKind} skill={sheet.skill} onClose={() => setSheet(null)} />}
      {sheet?.kind === "sma" && <SmaEnvSheet ctx={ctx} onClose={() => setSheet(null)} />}
      {sheet?.kind === "adb" && <AdbSheet onClose={() => setSheet(null)} onToast={(msg, err) => setToast({ msg, err })} />}
      <FileBridge ctx={ctx}/>
      {sheet?.kind === "files" && <FilesSheet key={JSON.stringify([sheet.phoneId,sheet.options])} ctx={ctx} phoneId={sheet.phoneId} options={sheet.options} onClose={() => setSheet(null)} />}
      {sheet?.kind === "phone" && <AddPhone ctx={ctx} onClose={() => setSheet(null)} />}
      {sheet?.kind === "account" && <AddAccount ctx={ctx} phoneId={sheet.phoneId} browserPlatform={sheet.browserPlatform} onClose={() => setSheet(null)} />}
      {sheet?.kind === "spaces" && <SpaceStore ctx={ctx} resume={sheet.resume} catalog={spaces.catalog} installed={spaces.installed}
        onChange={(l,continueTo)=>{
          setSpaces({...spaces,installed:l});
          if(continueTo && l.includes(continueTo.id??"")){setSheet(null);navigate(continueTo)}
          else if(nav.page==="space" && !l.includes(nav.id??""))navigate({page:"today"},"reset");
        }} onClose={()=>setSheet(null)}/>}
      {!setup && !loading && updOpen && upd && upd.version && <UpdateDialog s={upd} onClose={closeUpd} />}
      {approval && !review && <ApprovalDock request={approval} />}
      {loginOpen && <AccountSheet ctx={ctx} onClose={() => setLoginOpen(false)} />}
      {toast && <div className={`toast ${toast.err ? "err" : ""}`}><Icon name={toast.err ? "warning" : "check"} size={15}/>{toast.msg}</div>}
    </div>
  );
}
