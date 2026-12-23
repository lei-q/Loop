import { useEffect, useRef, useState } from "react";
import { snapshots, skillTitle, type Assigned, type PhoneView, type TodayView } from "../api";
import { activeWork } from "../brief";
import { Icon } from "./icons";

type Panel = "status" | null;

export interface TopCommandBarProps {
  today: TodayView | null;
  phones: PhoneView[];
  needCount: number;
  onOpenChat: () => void;
  onGoToday: () => void;
  onProgress: () => void;
  onOpenPhone: (id: string) => void;
  onTrace: (id: string) => void;
}

function phoneName(phones: PhoneView[], id?: string | null) {
  return id ? phones.find((phone) => phone.id === id)?.name : undefined;
}

export function TopCommandBar({ today, phones, needCount, onOpenChat, onGoToday, onProgress, onOpenPhone, onTrace }: TopCommandBarProps) {
  const [panel, setPanel] = useState<Panel>(null);
  const root = useRef<HTMLDivElement>(null);

  const [steps,count]=useState<Record<string,number>>({});
  const [assigned,assign]=useState<Assigned>();
  useEffect(()=>{
    let live=true;
    if(today) snapshots.assigned(today).then(async a=>{
      if(!live)return;
      assign(a);
      if(!activeWork(a).runs.length){count({});return}
      const recent=await snapshots.runs(today,false).catch(()=>[]);
      if(live)count(Object.fromEntries(recent.filter(r=>r.status==="running").map(r=>[r.id,r.steps])));
    }).catch(()=>{if(live)assign(undefined)});
    return ()=>{live=false};
  },[today]);
  const {runs,oneOffs,waiting}=activeWork(assigned);
  const activeRuns=[
    ...runs.map(r=>({id:r.id,handle:r.handle,task:skillTitle(r.skillId),phoneId:r.phoneId,open:()=>onTrace(r.id)})),
    ...oneOffs.map(r=>({id:r.id,handle:"一次性任务",task:r.title,phoneId:r.phoneId,open:()=>onOpenPhone(r.phoneId)})),
  ];
  const [index,rotate]=useState(0);
  useEffect(()=>{
    if(!today || panel) return;
    const t=setInterval(()=>rotate(i=>i+1),5000);
    return ()=>clearInterval(t);
  },[!!today,panel]);
  const phoneIssues = phones.filter((phone) => phone.waitingBack);
  const issueAccounts = today?.accounts.filter((account) => ["bad", "paused"].includes(account.status)) ?? [];
  const completed = today?.done24h ?? "—";
  const attentionTotal = (today?.asks.length ?? 0) + (today?.drafts.length ?? 0);
  const visibleAttention = Math.min(4, attentionTotal);
  const failures=today?.failed24h ?? 0;
  const hasAttention = failures>0 || waiting>0 || needCount > 0 || phoneIssues.length > 0 || issueAccounts.length > 0;
  const tone = hasAttention ? "need" : activeRuns.length ? "running" : "ok";
  const firstIssue = issueAccounts[0];
  const messages=[
    needCount && needCount+" 件事等你决定",
    firstIssue && firstIssue.handle+" · 账号异常",
    phoneIssues.length && phoneIssues.length+" 部手机暂时断开",
    ...activeRuns.map(r=>[phoneName(phones,r.phoneId),r.handle,r.task+"中",steps[r.id]!=null && "已走 "+steps[r.id]+" 步"].filter(Boolean).join(" · ")),
    waiting && waiting+" 项工作正在等你",
    failures && "近 24 小时有 "+failures+" 项失败",
  ].filter(Boolean);
  const summary=messages[index%messages.length] || (!today?"正在读取工作状态":!today.accounts.length?
    "先和 Loop 聊聊，执行手机任务时再连接设备":"Loop 正在照看 "+today.accounts.length+" 个账号");
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setPanel(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPanel(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  return <div className="top-command" ref={root}>
    <button className={`top-status ${tone}`} title={summary} aria-expanded={panel === "status"} onClick={() => setPanel(panel === "status" ? null : "status")}>
      <span className={`pd ${tone === "need" ? "need" : tone === "running" ? "or" : "ok"}`} />
      <span className="top-status-copy"><b>{summary}</b></span>
      <span className="top-status-caret"><Icon name={panel === "status" ? "chevronUp" : "chevronDown"} size={15} /></span>
    </button>
    <button className="tbb top-command-trigger" onClick={() => { setPanel(null); onOpenChat(); }}>
      问 Loop <span className="kbd">{navigator.platform.includes("Mac") ? "⌘" : "Ctrl+"}K</span>
    </button>
    {panel && <div className="top-popover status-popover" role="region" aria-label="Loop 工作状态" data-nodrag="" onClick={e=>{if ((e.target as HTMLElement).closest("button")) setPanel(null)}}>
        <div className="top-popover-heading"><div><span className="top-eyebrow">LOOP 工作状态</span><b>{needCount > 0 ? `今天有 ${needCount} 件事需要你` : activeRuns.length ? `Loop 正在执行 ${activeRuns.length} 件工作` : hasAttention?"有工作需要检查":"现在没有需要介入的事"}</b></div><span className={`top-live-dot ${tone}`} /></div>
        <div className="top-status-grid">
          <button className={needCount ? "attention" : ""} onClick={onGoToday}><strong>{needCount}</strong><span>待你处理</span></button>
          <button className={activeRuns.length ? "active" : ""} onClick={() => activeRuns[0]?.open()}><strong>{assigned?activeRuns.length:"—"}</strong><span>执行中</span></button>
          <button className={phoneIssues.length || issueAccounts.length ? "attention" : ""} onClick={() => phoneIssues[0] ? onOpenPhone(phoneIssues[0].id) : onGoToday()}><strong>{phoneIssues.length + issueAccounts.length}</strong><span>需检查</span></button>
          <button onClick={onProgress}><strong>{completed} / {today?.failed24h??"—"}</strong><span>24 小时完成 / 失败</span></button>
        </div>
        {(today?.asks.length || today?.drafts.length) ? <section className="top-status-section">
          <div className="top-section-label">待你处理 <small>{(today?.asks.length ?? 0) + (today?.drafts.length ?? 0)}</small></div>
          {[...(today?.asks ?? []).slice(0, 2).map((ask) => ({ id: ask.id, title: ask.title, meta: [ask.handle, phoneName(phones, ask.phoneId), "等待确认"].filter(Boolean).join(" · ") })),
            ...(today?.drafts ?? []).slice(0, 2).map((draft) => ({ id: draft.id, title: draft.kind === "reply" ? "有一条回复待审核" : "有一条内容待审核", meta: [draft.handle, phoneName(phones, draft.phoneId), "审核"].filter(Boolean).join(" · ") }))]
            .map((item) => <button className="top-action-row" key={item.id} onClick={onGoToday}><span className="top-row-dot need" /><span><b>{item.title}</b><small>{item.meta}</small></span><em>去处理</em></button>)}
        </section> : null}
        {activeRuns.length ? <section className="top-status-section">
          <div className="top-section-label">Loop 正在做 <small>{activeRuns.length}</small></div>
          {activeRuns.slice(0, 2).map((run) => <button className="top-action-row" key={run.id} onClick={run.open}><span className="top-row-dot running" /><span><b>{run.handle || "一项手机任务"}</b><small>{run.task}{steps[run.id]!=null && " · 已走 "+steps[run.id]+" 步"} · {phoneName(phones, run.phoneId) || "手机"}</small></span><em>查看</em></button>)}
        </section> : null}
        {!hasAttention && !today?.asks.length && !today?.drafts.length && !activeRuns.length && !phoneIssues.length && !issueAccounts.length && <div className="top-empty-state"><span><Icon name="check" size={22}/></span><div><b>现在没有需要介入的事</b><small>Loop 会继续照看账号，有变化时在这里告诉你</small></div></div>}
        {waiting > 0 && <div className="top-footnote">另有 {waiting} 项等待手机或人工条件满足</div>}
        <button className="top-command-open" onClick={onGoToday}>{attentionTotal > visibleAttention ? `查看全部待处理 · 还有 ${attentionTotal - visibleAttention} 件` : "打开今天的工作台"}</button>
    </div>}
  </div>;
}
