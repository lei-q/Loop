import { invoke } from "../loop/transport";
import { MobileFiles, FileWorker } from "./files";
import { useCallback, useEffect, useState } from "react";
import { onChanged } from "../loop/api";
import { onStatus, remote, statusText, type RemoteStatus } from "./remote";
import { Pair } from "./Pair";
import { Today } from "./tabs/Today";
import { Chats } from "./tabs/Chats";
import { Phones } from "./tabs/Phones";
import { Me } from "./tabs/Me";
import { Toast, useToast } from "./Toast";
import { ApprovalSheet } from "./ApprovalSheet";

// Drawn, not typed: the symbol characters we first used are missing from some Android fonts (shown as empty boxes).
const ICONS: Record<string, string> = {
  today: '<circle cx="11" cy="11" r="8"/><path d="M11 6v5l3 2"/>',
  chats: '<path d="M4 5h14a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H9l-4 3.5V15H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>',
  phones: '<rect x="6.5" y="2.5" width="9" height="17" rx="2"/><path d="M10 16.5h2"/>',
  files: '<path d="M2 5h7l2 2h9v11H2z"/>',
  me: '<circle cx="11" cy="7.5" r="3.5"/><path d="M4 19c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
};
const TABS = [
  { id: "today", label: "今天" },
  { id: "chats", label: "对话" },
  { id: "phones", label: "手机" },
  { id: "files", label: "文件" },
  { id: "me", label: "我的" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/** The phone remote: pair once, then five tabs onto the Loop running on your computer. */
export default function MobileApp() {
  const [st, setSt] = useState<RemoteStatus | null>(null);
  const [tab, setTab] = useState<TabId>(() => (sessionStorage.getItem("m-tab") as TabId) || "today");
  const [filesOnly,restrict]=useState(false);
  const [tick, setTick] = useState(0);
  const toast = useToast();

  const refreshStatus = useCallback(() => { remote.status().then(setSt).catch(() => {}); }, []);
  // Events sent while the link was down are lost (a takeover released when it dropped, say): read everything again once it is back.
  useEffect(() => {
    refreshStatus();
    return onStatus((s) => { setSt((p) => (p ? { ...p, status: s } : p)); if (s.state === "online") setTick((n) => n + 1); });
  }, [refreshStatus]);
  // The computer says something changed: every tab reads again. (Also every 15 s as a fallback.)
  useEffect(() => onChanged(() => setTick((n) => n + 1), 15000), []);
  const pick = (t: TabId) => { setTab(t); sessionStorage.setItem("m-tab", t); };

  useEffect(()=>{
    if(!st?.selfId || st.status?.state!=="online")return;
    let dead=false;
    invoke<{filesOnly:boolean}>("loop_exchange_mobile",{op:"access",data:{}}).then(r=>{
      if(dead)return;
      restrict(!!r?.filesOnly);
      if(r?.filesOnly)pick("files");
    }).catch(()=>{});
    return ()=>{dead=true};
  },[st?.selfId,st?.status?.state]);
  if (!st) return <div className="m-center dim">…</div>;
  if (!st.paired) return <Pair onDone={refreshStatus} />;

  const link = statusText(st.status, st.hostName);
  const down = st.status?.state !== "online";
  const ctx: MCtx = { pick, toast: toast.show, tick, offline: down, selfId: st.selfId, bump: () => setTick((n) => n + 1) };
  return (
    <div className="m-app">
      {link.tone !== "ok" && (
        <div className={`m-banner ${link.tone}`} role="status">
          {link.text}
          {st.status?.state === "unpaired" && <button className="m-link" onClick={async () => { await remote.forget(); refreshStatus(); }}>重新配对</button>}
        </div>
      )}
      <FileWorker key={ctx.selfId} ctx={ctx}/>
      <main className="m-main">
        {tab==="files" && <MobileFiles ctx={ctx}/>}
        {tab === "today" && <Today ctx={ctx} />}
        {tab === "chats" && <Chats ctx={ctx} />}
        {tab === "phones" && <Phones ctx={ctx} />}
        {tab === "me" && <Me status={st} link={link} onForgot={refreshStatus} />}
      </main>
      <nav style={filesOnly?{gridTemplateColumns:"1fr 1fr"}:undefined} className="m-tabs" aria-label="主导航">
        {TABS.filter(t=>!filesOnly||t.id==="files"||t.id==="me").map((t) => (
          <button key={t.id} className={tab === t.id ? "on" : ""} aria-current={tab === t.id ? "page" : undefined} onClick={() => pick(t.id)}>
            <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden dangerouslySetInnerHTML={{ __html: ICONS[t.id] }} />
            {t.label}
          </button>
        ))}
      </nav>
      {!filesOnly&&<ApprovalSheet toast={toast.show} offline={down} />}
      <Toast t={toast.t} />
    </div>
  );
}

export interface MCtx { pick:(tab:TabId)=>void; toast: (msg: string, err?: boolean) => void; tick: number; offline: boolean; selfId: string | null; bump: () => void }
