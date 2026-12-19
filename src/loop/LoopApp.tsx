import { SpaceHost, spaceCatalog } from "./SpaceHost";
import React, { useCallback, useEffect, useState } from "react";
import "./loop.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loop, onChanged, PhoneView, setSkillNames, setSmaSpecs, SpaceDef, TodayView } from "./api";
import { Pip } from "./ui/Pip";
import { TeachPanel } from "./ui/Teach";
import { Trace } from "./ui/Trace";
import { Today } from "./pages/Today";
import { Accounts } from "./pages/Accounts";
import { Phones } from "./pages/Phones";
import { Chat } from "./pages/Chat";
import { Settings } from "./pages/Settings";
import { Billing } from "./pages/Billing";
import { useAccount } from "./ui/Account";
import { FirstRun } from "./pages/FirstRun";
import { Screen } from "./ui/Screen";
import { Logo } from "./ui/Logo";
import { flashStage } from "./ui/stage";
import { FilesSheet, TransferChip } from "./ui/Files";
import { useChat } from "./pages/chatStore";
import { NewKind, NewTask } from "./ui/NewTask";
import { AddAccount, AddPhone } from "./ui/AddSheets";
import { SpaceStore } from "./pages/SpaceStore";
import { UpdateDialog, useUpdate } from "./ui/Update";
import { SmaEnvSheet, useSmaEnv } from "./ui/SmaEnv";
import { AdbSheet, useAdb } from "./ui/Adb";
import { ApprovalDock } from "./ui/Approval";

export type Nav = { page: "today" | "acct" | "chat" | "phones" | "settings" | "billing" | "first" | "dev" | "space"; id?: string; tab?: string };

type SheetState = { kind: "sma" } | { kind: "adb" } | { kind: "files"; phoneId: string } | { kind: "new"; newKind?: NewKind; skill?: string } | { kind: "phone" } | { kind: "account"; phoneId?: string } | { kind: "spaces" } | null;

export interface Ctx {
  go: (n: Nav) => void;
  pip: (phoneId: string) => void;
  trace: (runId: string) => void;
  toast: (msg: string, err?: boolean) => void;
  phones: PhoneView[];
  taken: string[];
  refresh: () => void;
  /** 交代一件事 / 添加手机 / 添加账号 */
  newTask: (skill?: string, kind?: NewKind) => void;
  addPhone: () => void;
  addAccount: (phoneId?: string) => void;
  /** 传文件 with a phone */
  files: (phoneId: string) => void;
  /** 安装 / 更换 adb */
  adb: () => void;
  sma: ReturnType<typeof useSmaEnv>;
  openSma: () => void;
}

// Rail icons: doc/loop.html ICON (22×22, stroke 1.3).
const ICONS: Record<string, string> = {
  today: '<circle cx="11" cy="11" r="7.5"/><path d="M11 6.5V11l3 2"/>',
  acct: '<circle cx="11" cy="7.5" r="3.5"/><path d="M4 18c0-3 3-5.5 7-5.5s7 2.5 7 5.5"/>',
  chat: '<path d="M3.5 5.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-6l-4 3.5v-3.5h-1a2 2 0 0 1-2-2z"/><path d="M7.5 8.5h7M7.5 11.5h4"/>',
  phones: '<rect x="6" y="2" width="10" height="18" rx="2.4"/><path d="M10 17h2"/>',
};
const RailIcon = ({ k }: { k: string }) => (
  <svg width="23" height="23" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" dangerouslySetInnerHTML={{ __html: ICONS[k] }} />
);
const SettingsIcon = () => (
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.3"><circle cx="10" cy="10" r="2.6" /><path d="M10 1.8v2.4M10 15.8v2.4M1.8 10h2.4M15.8 10h2.4M4.2 4.2l1.7 1.7M14.1 14.1l1.7 1.7M4.2 15.8l1.7-1.7M14.1 5.9l1.7-1.7" /></svg>
);
const BillIcon = () => (
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.3"><rect x="2.5" y="4.5" width="15" height="11" rx="2" /><path d="M2.5 8h15M6 12.5h3" /></svg>
);

/** Drag the window from empty parts of the title bar (double-click maximises, like a native bar). */
const dragWindow = (e: React.MouseEvent) => {
  if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, a, [data-nodrag]")) return;
  const w = getCurrentWindow();
  if (e.detail === 2) w.toggleMaximize();
  else w.startDragging();
};

export default function LoopApp() {
  const [nav, setNav] = useState<Nav>({ page: "today" });
  const [phones, setPhones] = useState<PhoneView[]>([]);
  const [taken, setTaken] = useState<string[]>([]);
  const [today, setToday] = useState<TodayView | null>(null);
  const [pip, setPip] = useState<string | null>(null);
  const [trace, setTrace] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; err?: boolean } | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("loop-theme") as any) ?? "dark");
  const [tick, setTick] = useState(0);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [upd] = useUpdate();
  const [adb] = useAdb();
  const sma = useSmaEnv(adb?.phase);
  // adb at start: if it's missing, open 安装 adb and start the download (unless the user closed
  // that dialog before — then 设置 → adb is where to do it).
  useEffect(() => { loop.smaSpecs().then(setSmaSpecs).catch(() => {}); }, []);
  useEffect(() => {
    loop.adbCheck().then((s) => {
      if (s.phase === "missing" && !s.dismissed) {
        setSheet({ kind: "adb" });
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
  const refresh = useCallback(() => {
    loop.skillTitles().then((l) => { if (setSkillNames(l)) setNames((n) => n + 1); }).catch(() => {});
    loop.phones().then(setPhones).catch(() => {});
    loop.takeoverState().then(setTaken).catch(() => {});
    loop.today().then(setToday).catch(() => {});
    setTick((t) => t + 1);
  }, []);
  useEffect(() => {
    refresh();
    return onChanged(refresh, 8000);
  }, [refresh]);
  useEffect(() => {
    // First run: no accounts yet.
    if (today && today.accounts.length === 0 && nav.page === "today") setNav({ page: "first" });
  }, [today]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3400);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // Esc goes to the phone (返回) while typing into a taken-over phone.
      if (e.key === "Escape" && !(e.target as HTMLElement)?.closest?.("textarea[aria-label='输入到手机']")) {
        setPip(null);
        setTrace(null);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setSheet({ kind: "new" });
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setNav({ page: "chat" });
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  useEffect(() => localStorage.setItem("loop-theme", theme), [theme]);

  const ctx: Ctx = {
    go: n => {
      if (n.page !== "space") return setNav(n);
      const id = n.id ?? spaces.installed[0];
      if (id && spaces.installed.includes(id)) setNav({ ...n, id });
      else setSheet({ kind: "spaces" });
    },
    // A phone already shown big on this page flashes instead of opening a second mirror.
    pip: (id: string) => { if (!flashStage(id)) setPip(id); },
    trace: setTrace,
    toast: (msg, err) => setToast({ msg, err }),
    phones,
    taken,
    refresh,
    newTask: (skill, newKind) => setSheet({ kind: "new", skill, newKind }),
    addPhone: () => setSheet({ kind: "phone" }),
    addAccount: (phoneId) => setSheet({ kind: "account", phoneId }),
    files: (phoneId) => setSheet({ kind: "files", phoneId }),
    adb: () => setSheet({ kind: "adb" }),
    sma,
    openSma: () => setSheet({ kind: "sma" }),
  };
  const mySpaces = spaces.installed.map((id) => spaces.catalog.find((c) => c.id === id)).filter(Boolean) as SpaceDef[];
  const curSpace = nav.page === "space" ? mySpaces.find((c) => c.id === nav.id) : undefined;
  const needCount = (today?.asks.length ?? 0) + (today?.drafts.length ?? 0);
  const hideDock = nav.page === "phones" || nav.page === "first";
  const acct = useAccount();
  const items: [Nav["page"], string][] = [["today", "今天"], ["acct", "账号"], ["chat", "对话"], ["phones", "手机"]];

  return (
    <div className={`loop ${theme}`}>
      <div className="tb" onMouseDown={dragWindow}>
        <div className="logo"><Logo size={20} />Loop</div>
        <div className="status">
          {today ? <><span className={`pd ${needCount ? "or" : "ok"}`} /><b>{needCount ? `${needCount} 件事需要你` : "都处理好了"}</b> · {phones.length} 部手机 · {today.accounts.length} 个号</> : "…"}
        </div>
        <TransferChip ctx={ctx} />
        {acct?.outOfCredits && <button className="tbb warn" title="用 Loop 官方的模型调用被拒绝了" onClick={() => setNav({ page: "billing" })}>积分不足 · 去充值</button>}
        <button className="tbb pri" onClick={() => setSheet({ kind: "new" })}>＋ 交代一件事 <span className="kbd">⌘N</span></button>
        {upd && ["available", "downloading", "ready"].includes(upd.phase) && (
          <button className="tbb" title="新版本" onClick={() => setUpdOpen(true)}>
            <span className="pd ok" />{upd.phase === "available" ? `新版本 ${upd.version}` : upd.phase === "downloading" ? <>下载中 {upd.progress != null ? `${Math.round(upd.progress * 100)}%` : ""}<span className="tb-prog"><i style={{ width: `${(upd.progress ?? 0) * 100}%` }} /></span></> : "空闲时更新"}
          </button>
        )}
        <button className="tbb" title="主题" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
          <svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.4" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M7 1.6a5.4 5.4 0 0 1 0 10.8z" fill="currentColor" /></svg>
        </button>
      </div>
      <div className={`frame ${hideDock ? "nodock" : ""}`}>
        <nav className="rail">
          {items.map(([p, label]) => (
            <button key={p} className={`it ${nav.page === p ? "on" : ""}`} onClick={() => setNav({ page: p })}>
              <RailIcon k={p} />
              {label}
              {p === "today" && needCount > 0 && <span className="badge">{needCount}</span>}
              {p === "chat" && chatDot && nav.page !== "chat" && <span className="rdot" title={chat.unread.length ? "Loop 回复了" : "Loop 在想…"} />}
            </button>
          ))}
          <div className="sep" />
          <div className="slb">空间</div>
          {mySpaces.map((sp) => (
            <button key={sp.id} title={sp.name} className={`it ${nav.page === "space" && nav.id === sp.id ? "on" : ""}`} onClick={() => setNav({ page: "space", id: sp.id })}>
              <span className="sq" style={{ background: `color-mix(in srgb, ${sp.color} 18%, transparent)`, color: sp.color }}>
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" >{sp.iconPath ? <path d={sp.iconPath} /> : <circle cx="10" cy="10" r="5" />}</svg>
              </span>
              {sp.short}
            </button>
          ))}
          <button className="it addsp" title="添加空间" onClick={() => setSheet({ kind: "spaces" })}>＋</button>
          <div className="grow" />
          <button className={`it ${nav.page === "billing" ? "on" : ""}`} onClick={() => setNav({ page: "billing" })}><BillIcon />账单
            {acct?.outOfCredits && <span className="rdot" title="Loop 官方积分不足" />}
          </button>
          <button className={`it ${nav.page === "settings" ? "on" : ""}`} onClick={() => setNav({ page: "settings" })}><SettingsIcon />设置
            {adbBad && <span className="rdot" title="没有 adb，连不上手机" />}
          </button>
        </nav>
        <main className="main">
          {nav.page === "today" && <Today ctx={ctx} data={today} />}
          {nav.page === "acct" && <Accounts ctx={ctx} id={nav.id} tab={nav.tab} tick={tick} />}
          {nav.page === "chat" && <Chat ctx={ctx} data={today} tick={tick} mention={nav.id} />}
          {nav.page === "phones" && <Phones ctx={ctx} id={nav.id} tab={nav.tab === "sched" ? "sched" : undefined} tick={tick} />}
          {nav.page === "settings" && <Settings ctx={ctx} tab={nav.tab} />}
          {nav.page === "billing" && <Billing ctx={ctx} />}
          {nav.page === "first" && <FirstRun ctx={ctx} />}
          {nav.page === "space" && curSpace && <SpaceHost key={curSpace.id} id={curSpace.id} ctx={ctx} accounts={today?.accounts ?? []} tab={nav.tab} tick={tick} />}
        </main>
        {!hideDock && (
          <aside className="dock">
            <span className="lb">手机</span>
            {phones.map((p, i) => {
              const need = p.needsYou > 0 || taken.includes(p.id);
              return (
                <button key={p.id} className={`ph ${pip === p.id ? "on" : ""} ${need ? "need" : ""} ${p.waitingBack ? "lost" : ""}`} onClick={() => ctx.pip(p.id)} title={`${p.name} · ${p.region === "cn" ? "国内" : "海外"}${p.waitingBack ? " · 断了，在等它回来" : p.running ? ` · 正在${p.running}` : ""}`}>
                  <div className="mini"><Screen serial={p.serial} thumb={3000} /></div>
                  <span className="st2" />
                  <span className="lbl"><b>{String.fromCharCode(65 + i)}</b><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span></span>
                </button>
              );
            })}
            <button className="ph add" onClick={ctx.addPhone} title="添加一部手机"><div className="mini">＋</div><span className="lbl">添加</span></button>
          </aside>
        )}
      </div>
      {pip && <Pip ctx={ctx} phoneId={pip} onClose={() => setPip(null)} />}
      <TeachPanel ctx={ctx} />
      {trace && (
        <>
          <div className="veil" onClick={() => setTrace(null)} />
          <Trace ctx={ctx} runId={trace} onClose={() => setTrace(null)} />
        </>
      )}
      {sheet?.kind === "new" && <NewTask ctx={ctx} kind={sheet.newKind} skill={sheet.skill} onClose={() => setSheet(null)} />}
      {sheet?.kind === "sma" && <SmaEnvSheet ctx={ctx} onClose={() => setSheet(null)} />}
      {sheet?.kind === "adb" && <AdbSheet onClose={() => setSheet(null)} onToast={(msg, err) => setToast({ msg, err })} />}
      {sheet?.kind === "files" && <FilesSheet ctx={ctx} phoneId={sheet.phoneId} onClose={() => setSheet(null)} />}
      {sheet?.kind === "phone" && <AddPhone ctx={ctx} onClose={() => setSheet(null)} />}
      {sheet?.kind === "account" && <AddAccount ctx={ctx} phoneId={sheet.phoneId} onClose={() => setSheet(null)} />}
      {sheet?.kind === "spaces" && <SpaceStore ctx={ctx} catalog={spaces.catalog} installed={spaces.installed} onChange={(l) => { setSpaces({ ...spaces, installed: l }); if (nav.page === "space" && !l.includes(nav.id ?? "")) setNav({ page: "today" }); }} onClose={() => setSheet(null)} />}
      {updOpen && upd && upd.version && <UpdateDialog s={upd} onClose={closeUpd} />}
      <ApprovalDock toast={ctx.toast} />
      {toast && <div className={`toast ${toast.err ? "err" : ""}`}>{toast.msg}</div>}
    </div>
  );
}
