import { publishLabel } from "../publishTime";
import { useEffect, useState } from "react";
import { dateLabel, loop, snapshots, type Assigned, type CalItem, type RunView, type TodayView, skillTitle, schedText } from "../api";
import { workStatus, workOrigin, when } from "../operations";
import { select } from "./chatStore";
import { Follow, desktop } from "../ui/CycleCard";
import type { Ctx } from "../LoopApp";
import { userFacingError } from "../ui/userFacing";
import { AccountLink } from "../ui/AccountLink";

const dayStart = (offset=0) => {
  const date=new Date();
  date.setDate(date.getDate()+offset);
  return date.setHours(0,0,0,0);
};

function Calendar({ctx}:{ctx:Ctx}) {
  const [offset,move]=useState(0);
  const [items,set]=useState<CalItem[]>([]);
  const [error,fail]=useState("");
  useEffect(()=>{
    let live=true;
    fail(""); set([]);
    snapshots.calendar(ctx.today,dayStart(offset)).then(xs=>{if(live)set(xs)}).catch(e=>{if(live)fail(String(e))});
    return ()=>{live=false};
  },[offset,ctx.today]);
  return <>
    <div className="op-heading"><button className="btn sm" onClick={()=>move(offset-7)}>前 7 天</button>
      <button className="btn sm" onClick={()=>move(0)}>今天起</button><button className="btn sm" onClick={()=>move(offset+7)}>后 7 天</button>
      <small>电脑当地时间 · 包括预计的周期安排</small>
    </div>
    {error || Array.from({length:7},(_,i)=>{
      const from=dayStart(offset+i), to=dayStart(offset+i+1);
      const planned=ctx.scheduled.filter(x=>!x.error && x.plannedAt>=from && x.plannedAt<to);
      const day=items.filter(x=>x.at>=from && x.at<to).sort((a,b)=>a.at-b.at);
      return <div key={from} className="op-line"><strong>{dateLabel(from)}</strong>
        {planned.map(p=><button className="btn sm" key={p.id} onClick={()=>ctx.go({page:"space",id:"broadcast",tab:"log"})}>
          {when(p.plannedAt).slice(-5)} {ctx.today?.accounts.find(a=>a.id===p.accountId)?.handle} · {p.title}
        </button>)}
        {day.map((x,index)=><button key={index} className="btn sm" onClick={()=>ctx.go({page:"acct",id:x.accountId,tab:"jobs"})}>
          {when(x.at).slice(-5)} {ctx.today?.accounts.find(a=>a.id===x.accountId)?.handle} · {x.title||skillTitle(x.kind)}
        </button>)}{!day.length && !planned.length && <small>暂无记录</small>}
      </div>
    })}
  </>;
}

export function Progress({ctx,tick,data}:{ctx:Ctx;tick:number;data:TodayView}) {
  const [mode,setMode]=useState("近期");
  const [assigned,setAssigned]=useState<Assigned>();
  const [history,setHistory]=useState<RunView[]>([]);
  const [error,setError]=useState("");
  const [filter,setFilter]=useState("");
  const [limit,more]=useState(30);
  const full=mode!=="近期";
  useEffect(()=>{
    let live=true;
    const jobs=snapshots.assigned(data);
    const runs=snapshots.runs(data,full);
    Promise.all([jobs,runs]).then(([a,h])=>{
      if(live){setAssigned(a);setHistory(h);setError("")}
    }).catch(e=>{if(live)setError(String(e))});
    return ()=>{live=false};
  },[tick,full,data]);
  const queue=assigned?.upcoming ?? [];
  const jobs=assigned?.jobs ?? [];
  const oneOffs=assigned?.oneOffs ?? [];
  const active=(s:string)=>["asking","need_you","running","paused"].includes(s);
  const running=queue.filter(r=>r.status==="running").length+oneOffs.filter(t=>t.status==="running").length;
  const actions={...desktop(ctx),grouped:true};
  const rows=new Map([...data.recent,...history].map(r=>[r.id,r]));
  const matches=(id:string|null)=>!filter || id===filter;
  const done=[...rows.values()].filter(r=>matches(r.accountId) && ["failed","done","stopped","cancelled"].includes(r.status))
    .filter(r=>full || (r.endedAt??r.startedAt??r.plannedAt??0)>=Date.now()-86400000)
    .filter(r=>mode==="一次性任务" ? !r.jobId : mode==="定时任务" ? !!r.jobId : true)
    .filter(r=>mode!=="失败" || r.status==="failed").sort((a,b)=>(b.endedAt??0)-(a.endedAt??0));
  const [acting,setActing]=useState(false);
  async function act(fn:()=>Promise<unknown>, notice:string) {
    if(acting) return;
    setActing(true);
    try { await fn(); ctx.toast(notice); ctx.refresh(); }
    catch(err){ctx.toast(String(err),true)}
    finally {setActing(false)}
  }
  function origin(threadId: string | null | undefined, id:string,time?:number) {
    const thread=threadId ?? workOrigin(id,time);
    return thread && <button className="plain" onClick={()=>{select(thread);ctx.openChat()}}>原对话</button>;
  }
  return <section id="progress" tabIndex={-1}>
    <div className="op-heading"><h2>任务与记录</h2><small>{running} 项执行中</small>
      <button className="plain" onClick={()=>{setMode(full?"近期":"全部");setFilter("")}}>{full?"收起":"全部任务"}</button>
    </div>
    <div className="card op-block">
      {error && <div className="down">{userFacingError(error)} <details><summary>查看原因</summary><code>{error}</code></details></div>}
      {full && <div className="op-heading"><div className="seg">{["全部","一次性任务","定时任务","长期目标","日历","失败"].map(t=>
        <button className={mode===t?"on":""} key={t} onClick={()=>setMode(t)}>{t}</button>)}</div>
        {mode!=="日历" && mode!=="长期目标" && <select aria-label="筛选工作账号" value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">全部账号</option>{data.accounts.map(a=><option key={a.id} value={a.id}>{a.handle}</option>)}</select>}
      </div>}
      {mode==="日历" ? <Calendar ctx={ctx}/> : mode==="长期目标" ? <Follow data={data} actions={actions} goalsOnly/> : <>
        {mode!=="定时任务" && oneOffs.filter(t=>matches(t.accountId) && (mode==="失败"?t.status==="failed":full || active(t.status))).map(t=>
          <div className="op-line" key={t.id}>
            <button className="plain" onClick={()=>{select(t.threadId);ctx.go({page:"chat"})}}>{t.title}</button>
            <small>{ctx.phones.find(p=>p.id===t.phoneId)?.name} · {when(t.createdAt)}</small><span className="sp"/>
            {t.status==="asking"?"等你回答":t.status==="need_you"?"等你接管":workStatus({skillId:t.accountId?"social.publish":"",status:t.status})}
          </div>)}
        {mode==="一次性任务" && !done.length && !oneOffs.some(t=>matches(t.accountId)) && !queue.some(r=>!r.jobId && matches(r.accountId)) &&
          <p className="dim">暂无一次性任务。可以在对话里交代一件事。</p>}
        {mode!=="一次性任务" && ctx.scheduled.filter(p=>matches(p.accountId) && (mode!=="失败" || p.error))
          .sort((a,b)=>Number(!!b.error)-Number(!!a.error) || a.plannedAt-b.plannedAt)
          .slice(0,full?undefined:3).map(p=>
          <div className="op-line" key={p.id}>
            <b><AccountLink ctx={ctx} id={p.accountId} label={data.accounts.find(a=>a.id===p.accountId)?.handle || "已移除账号"}/> · {p.title}</b>
            <small>{publishLabel(p.plannedAt, p.publishZone)}</small><span className="sp"/>
            {p.error ? <span className="down">{userFacingError(p.error)} <details><summary>查看原因</summary><code>{p.error}</code></details></span> : "已排期"}
            <button className="plain" onClick={()=>ctx.go({page:"space",id:"broadcast",tab:"log"})}>分发记录</button>
            <button className="btn sm" disabled={acting} onClick={()=>{
              if(confirm(p.error?"移除此失败记录？":"取消这条定时发布？")) void act(()=>loop.cancelScheduledPost(p.id),p.error?"已移除":"已取消排期")
            }}>{p.error?"移除记录":"取消排期"}</button>
          </div>)}
        {(mode==="全部" || !full) && assigned?.paused.filter(p=>matches(p.id)).map(p=>
          <div className="op-line" key={p.id}><span className="down"><AccountLink ctx={ctx} id={p.id} label={p.handle}/> 已暂停 · {p.note}</span><span className="sp"/>
            <button className="btn sm pri" disabled={acting} onClick={()=>act(()=>loop.resumeAccount(p.id), `${p.handle} 已恢复 · 排着的事会接着做`)}>恢复这个号</button>
          </div>)}
        {mode!=="失败" && queue.filter(r=>matches(r.accountId) && (!full ? ["running","waiting"].includes(r.status) :
          mode==="一次性任务" ? !r.jobId : mode==="定时任务" ? !!r.jobId : true)).slice(0,full?undefined:5).map(r=>
          <div className="op-line" key={r.id}><b>{skillTitle(r.skillId)}</b> <AccountLink ctx={ctx} id={r.accountId} label={r.handle || r.phoneId}/> <small>{when(r.startedAt ?? r.plannedAt)}</small>
            <span className="sp"/>{workStatus(r)}{origin(r.originThread,r.jobId ?? r.id,r.startedAt ?? r.plannedAt ?? undefined)}
            {(r.status==="queued" || r.status==="yielded") && <button className="btn sm" disabled={acting} onClick={()=>act(()=>loop.holdRun(r.id,!r.held),r.held?"已恢复排队":"已暂停")}>{r.held?"继续":"暂停"}</button>}
            <button className="plain" onClick={()=>r.status==="running" ? ctx.trace(r.id) : ctx.go({page:"phones",id:r.phoneId,tab:"tasks"})}>{r.status==="running"?"查看进度":"管理"}</button>
          </div>)}
        {(mode==="定时任务" || mode==="全部") && jobs.filter(j=>matches(j.accountId) && (full || j.enabled && j.nextAt && !queue.some(r=>r.jobId===j.id)))
          .sort((a,b)=>(a.nextAt??Infinity)-(b.nextAt??Infinity)).slice(0,full?undefined:3).map(j=>
          <div key={j.id} className="op-line"><button className="plain" onClick={()=>ctx.go({page:"acct",id:j.accountId,tab:"jobs"})}>
            {skillTitle(j.skillId)} · {j.handle}</button><small>{schedText(j.schedule)}</small><span className="sp"/>{j.enabled ? "下次 "+when(j.nextAt) : "已暂停"} {origin(j.originThread,j.id)}</div>)}
        {(done.length>0 || !full) && <details key={mode} open={full}>
          <summary>{full ? "历史记录" : "最近 24 小时"} · {done.filter(x=>x.status==="done").length} 项执行完成，{done.filter(x=>x.status==="failed").length} 项失败</summary>
          {done.slice(0,limit).map(r=><div key={r.id} className="op-line">
            <button className="plain" onClick={()=>ctx.trace(r.id)}>{skillTitle(r.skillId)} · {r.handle || r.phoneId}</button>
            <small>{when(r.endedAt ?? r.startedAt)}</small><span className="sp"/>{origin(r.originThread,r.jobId ?? r.id,r.startedAt ?? r.plannedAt ?? undefined)}
            <span className={r.status==="failed"?"down":"dim"}>{data.cycle?.work.some(w=>w.runId===r.id&&w.verification)?"已核实公开":workStatus(r)}{r.error && <> · {userFacingError(r.error)} <details><summary>查看原因</summary><code>{r.error}</code></details></>}</span>
            {r.status==="failed" && r.jobId && jobs.some(j=>j.id===r.jobId && j.enabled) &&
              !r.skillId.endsWith(".publish") && !queue.some(x=>x.jobId===r.jobId) &&
              !assigned?.paused.some(x=>x.id===r.accountId) && <button className="btn sm" disabled={acting} onClick={()=>{
                if(confirm("按当前周期任务的参数和审核方式，再执行一次「"+skillTitle(r.skillId)+"」？")) void act(()=>loop.runJob(r.jobId!),"已排队，等待执行");
              }}>再执行一次</button>}
            {r.status==="failed" && <button className="btn sm" onClick={()=>ctx.go({page:"phones",id:r.phoneId,tab:"tasks"})}>恢复与管理</button>}
          </div>)}
          {done.length>limit && <button className="btn sm" onClick={()=>more(limit+30)}>查看更多</button>}
        </details>}
      </>}
    </div>
    {(!full || mode==="全部") && <Follow data={data} actions={actions}/>}
  </section>;
}
