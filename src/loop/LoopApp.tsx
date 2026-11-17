import React, { useCallback, useEffect, useState } from "react";
import "./loop.css";
import { loop, onChanged, PhoneView, TodayView } from "./api";
import { Pip } from "./ui/Pip";
import { Trace } from "./ui/Trace";
import { Today } from "./pages/Today";
import { Accounts } from "./pages/Accounts";
import { Phones } from "./pages/Phones";
import { Chat } from "./pages/Chat";
import { Settings } from "./pages/Settings";
import { FirstRun } from "./pages/FirstRun";
import { Screen } from "./ui/Screen";

export type Nav = { page: "today" | "acct" | "chat" | "phones" | "settings" | "first" | "dev"; id?: string; tab?: string };

export interface Ctx {
  go: (n: Nav) => void;
  pip: (phoneId: string) => void;
  trace: (runId: string) => void;
  toast: (msg: string, err?: boolean) => void;
  phones: PhoneView[];
  taken: string[];
  refresh: () => void;
}

const ICONS: Record<string, React.ReactElement> = {
  today: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4" /></svg>,
  acct: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5c1.2-3.3 3.8-5 7-5s5.8 1.7 7 5" /></svg>,
  chat: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M4.5 6.5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4 3v-3h0.5a2 2 0 0 1-2-2z" /></svg>,
  phones: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="7" y="3" width="10" height="18" rx="2.5" /><path d="M11 17.5h2" /></svg>,
  settings: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="12" cy="12" r="3" /><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M6 18l1.4-1.4M16.6 7.4 18 6" /></svg>,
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

  const refresh = useCallback(() => {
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
      if (e.key === "Escape") {
        setPip(null);
        setTrace(null);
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
    go: setNav,
    pip: setPip,
    trace: setTrace,
    toast: (msg, err) => setToast({ msg, err }),
    phones,
    taken,
    refresh,
  };
  const needCount = (today?.asks.length ?? 0) + (today?.drafts.length ?? 0);
  const hideDock = nav.page === "phones" || nav.page === "first";
  const items: [Nav["page"], string][] = [["today", "今天"], ["acct", "账号"], ["chat", "对话"], ["phones", "手机"]];

  return (
    <div className={`loop ${theme}`}>
      <div className="tb" data-tauri-drag-region>
        <div className="logo">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4.5" /></svg>
          Loop
        </div>
        <div className="status" data-tauri-drag-region>
          {today ? <><span className={`pd ${needCount ? "need" : "ok"}`} style={{ marginRight: 8 }} /><b>{needCount ? `${needCount} 件事需要你` : "都处理好了"}</b> · {phones.length} 部手机 · {today.accounts.length} 个号</> : "…"}
        </div>
        <button className="btn sm gh" onClick={() => setNav({ page: "chat" })}>问 Loop<span className="kbd">⌘J</span></button>
        <button className="btn sm gh" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? "浅色" : "深色"}</button>
      </div>
      <div className={`frame ${hideDock ? "nodock" : ""}`}>
        <nav className="rail">
          {items.map(([p, label]) => (
            <button key={p} className={`it ${nav.page === p ? "on" : ""}`} onClick={() => setNav({ page: p })}>
              {ICONS[p]}
              {label}
              {p === "today" && needCount > 0 && <span className="badge">{needCount}</span>}
            </button>
          ))}
          <div className="grow" />
          <button className={`it ${nav.page === "settings" ? "on" : ""}`} onClick={() => setNav({ page: "settings" })}>{ICONS.settings}设置</button>
        </nav>
        <main className="main">
          {nav.page === "today" && <Today ctx={ctx} data={today} />}
          {nav.page === "acct" && <Accounts ctx={ctx} id={nav.id} tab={nav.tab} tick={tick} />}
          {nav.page === "chat" && <Chat ctx={ctx} data={today} />}
          {nav.page === "phones" && <Phones ctx={ctx} id={nav.id} tick={tick} />}
          {nav.page === "settings" && <Settings ctx={ctx} />}
          {nav.page === "first" && <FirstRun ctx={ctx} />}
        </main>
        {!hideDock && (
          <aside className="dock">
            {phones.map((p, i) => (
              <button key={p.id} className="ph" onClick={() => setPip(p.id)} title={`${p.name} · ${p.region === "cn" ? "国内" : "海外"}`}>
                <div className="mini" style={{ position: "relative" }}><Screen serial={p.serial} /></div>
                <span className={`pd ${p.needsYou ? "need" : taken.includes(p.id) ? "need" : "ok"}`} />
                <span className="lbl"><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>{String.fromCharCode(65 + i)}</span>
              </button>
            ))}
          </aside>
        )}
      </div>
      {pip && <Pip ctx={ctx} phoneId={pip} onClose={() => setPip(null)} />}
      {trace && (
        <>
          <div className="veil" onClick={() => setTrace(null)} />
          <Trace ctx={ctx} runId={trace} onClose={() => setTrace(null)} />
        </>
      )}
      {toast && <div className={`toast ${toast.err ? "err" : ""}`}>{toast.msg}</div>}
    </div>
  );
}
