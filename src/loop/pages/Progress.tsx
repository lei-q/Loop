import {uncertainDelivery} from "../ui/userFacing";
import { WebTasks, liveWork } from "../ui/WebWork";
import {HealthPanel, DeviceSignals} from "../ui/DeviceHealth";
import { ScheduleSheet } from "../ui/Assigned";
import { useViewState } from "../../../spaces/sdk";
import { CycleCard } from "../ui/CycleCard";
import type { Work } from "../cycle";
import { publishLabel } from "../publishTime";
import { type ReactNode, useEffect, useState } from "react";
import type {Content} from "../api";
import { dateLabel, loop, snapshots, recentRunsSince, type Assigned, type CalItem, type RunView, type TodayView, skillTitle, schedText } from "../api";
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

function Calendar({ctx,filter}:{ctx:Ctx;filter:string}) {
  const [offset,move]=useViewState("calendar",0);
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
      const planned=ctx.scheduled.filter(x=>(!filter||x.accountId===filter)&&!x.error && x.plannedAt>=from && x.plannedAt<to);
      const day=items.filter(x=>(!filter||x.accountId===filter)&&x.at>=from && x.at<to).sort((a,b)=>a.at-b.at);
      return <div key={from} className="op-line"><strong>{dateLabel(from)}</strong>
        {planned.map(p=><button className="btn sm" key={p.id} onClick={()=>ctx.go({page:"space",id:"broadcast",tab:"log",task:{kind:"schedule",id:p.id},focus:"schedule-"+p.id})}>
          {when(p.plannedAt).slice(-5)} {ctx.identities.find(a=>a.id===p.accountId)?.handle??"已移除账号"} · {p.title}
        </button>)}
        {day.map((x,index)=><button key={index} className="btn sm" onClick={()=>ctx.go({page:"today",focus:"progress",task:{kind:x.targetKind??"content",id:x.targetId??"",item:x}})}>
          {when(x.at).slice(-5)} {ctx.identities.find(a=>a.id===x.accountId)?.handle??"已移除账号"} · {x.title||skillTitle(x.kind)}
        </button>)}{!day.length && !planned.length && <small>暂无记录</small>}
      </div>
    })}
  </>;
}

function ContentRecord({ctx,id,accountId,tick}:{ctx:Ctx;id:string;accountId:string;tick:number}){
  const [content,set]=useState<Content|null>();
  const [error,fail]=useState("");
  useEffect(()=>{
    let live=true;
    loop.account(accountId).then(detail=>{
      if(live){set(detail.contents.find(c=>c.id===id&&c.accountId===accountId)??null);fail("")}
    }).catch(e=>{if(live)fail(String(e))});
    return ()=>{live=false};
  },[accountId,id,tick]);
  if(error)return <p role="alert">无法核对原内容 · {userFacingError(error)}</p>;
  if(!content)return <small>{content===null?"原内容已移除或不可用，仅保留日历摘要。":"正在核对原内容…"}</small>;
  const draft=ctx.today?.drafts.find(d=>d.accountId===accountId&&d.context?.content_id===id);
  return <>
    <p>{content.body||content.brief||content.title} · {content.media.length} 份素材</p>
    {draft?<button className="plain" onClick={()=>ctx.go({page:"acct",id:accountId,tab:"content",draftId:draft.id})}>核对当前稿件</button>:
      ["scheduled","failed","published"].includes(content.status)&&<button className="plain" onClick={()=>ctx.go({page:"acct",id:accountId,tab:"content",focus:"content-"+id})}>查看原内容记录</button>}
  </>;
}

type OutcomeRun = {
  id: string;
  skillId: string;
  status: string;
  error?: string | null;
  recovered?: boolean;
  endedAt?: number | null;
  startedAt?: number | null;
};

function OutcomeCard({ctx,run,work}:{ctx:Ctx;run:OutcomeRun;work?:Work}) {
  const publish = run.skillId.endsWith(".publish") || !!work?.distribution;
  const failed = run.status === "failed" || work?.state === "failed";
  const finished = ["done", "failed", "stopped", "cancelled", "canceled"].includes(run.status);
  const verified = !!work?.verification || ["tracking", "reviewed"].includes(work?.state ?? "");
  const target = work?.title || work?.topic || skillTitle(run.skillId);
  const status = failed
    ? "需要核对"
    : run.status === "running"
      ? "执行中"
      : run.status === "queued"
        ? "等待执行"
        : publish
          ? verified ? "已核实公开" : "执行完成 · 待核实公开"
          : workStatus(run);
  const evidence = failed
    ? userFacingError(run.error || work?.error || "")
    : work?.verification || work?.candidate || (publish && finished
      ? "执行记录已保存，公开状态尚未核实。"
      : finished ? "执行轨迹已保存，可查看每一步。" : "Loop 正在处理这项工作。");
  const next = failed
    ? "先核对现场和失败步骤，本次不会自动重复提交。"
    : run.status === "running" || run.status === "queued"
      ? "等待执行完成，状态会回到这条记录。"
      : publish && !verified
        ? "核对平台公开状态，确认后回写结果。"
        : verified
          ? "查看数据监测，决定是否继续观察或调整。"
          : "需要更多信息时，打开执行轨迹继续核对。";
  const tone = failed ? "failed" : verified ? "done" : run.status === "running" ? "running" : "pending";
  return <section className="outcome-card" aria-label="这次结果">
    <div className="outcome-head">
      <div><b>这次结果</b><small>{target}</small></div>
      <span className={`outcome-status ${tone}`}>{status}</span>
    </div>
    <ol className="outcome-steps" aria-label="结果进度">
      <li className="done"><b>目标</b><span>范围已确定</span></li>
      <li className={failed ? "failed" : finished ? "done" : "running"}><b>执行</b><span>{failed ? "未完成" : finished ? "记录已保存" : "正在处理"}</span></li>
      <li className={failed ? "failed" : verified ? "done" : "pending"}><b>{publish ? "公开核实" : "结果"}</b><span>{failed ? "待核对" : verified ? "已有证据" : finished ? "待确认" : "等待中"}</span></li>
    </ol>
    <div className="outcome-evidence"><b>证据</b><span>{evidence}</span></div>
    <div className="outcome-next"><b>下一步</b><span>{next}</span></div>
    <div className="op-actions">
      {publish && !verified && <button className="btn sm" onClick={()=>ctx.go(work
        ? {page:"space",id:"broadcast",tab:"log",focus:"cycle-"+work.id}
        : {page:"space",id:"broadcast",tab:"log"})}>{work ? "核对发布记录" : "打开发布记录"}</button>}
      {verified && work && <button className="btn sm" onClick={()=>ctx.go({page:"space",id:"ops",tab:"monitor",focus:"monitor-"+work.accountId})}>查看数据监测</button>}
      <button className="plain" onClick={()=>ctx.trace(run.id)}>执行轨迹</button>
    </div>
  </section>;
}

function TaskGroup({label,count,children,collapsed=false}:{label:string;count:number;children:ReactNode;collapsed?:boolean}){
  const [closed,toggle]=useViewState("group."+label+"."+collapsed,collapsed);
  if(!count)return null;
  return <section className="task-group">
    <button className="task-group-title" aria-expanded={!closed} onClick={()=>toggle(!closed)}>
      {label}<small>{count}</small><span aria-hidden="true">{closed?"＋":"−"}</span>
    </button>
    {!closed&&children}
  </section>;
}

function TaskRow({title,meta,status,tone,actions,detail}:{title:ReactNode;meta?:ReactNode;status:string;tone?:string;actions?:ReactNode;detail?:ReactNode}){
  return <div className="op-line task-row">
    <div className="task-main"><div className="task-title">{title}</div><small>{meta}</small></div>
    <span className="task-state" data-tone={tone}>{status}</span>
    {actions&&<div className="task-actions">{actions}</div>}
    {detail&&<div className="task-detail">{detail}</div>}
  </div>;
}

export function Progress({ctx,tick,data}:{ctx:Ctx;tick:number;data:TodayView}) {
  const target=ctx.nav.task;
  const result = ctx.nav.reviewResult;
  const [mode,setMode]=useViewState("mode",target?.kind==="job"?"定时任务":target?"全部":"近期");
  const [showTarget,show]=useViewState("target",!!target);
  const [selected,pick]=useViewState("job","");
  const [recovery,inspect]=useViewState("recovery","");
  const [editing,edit]=useState(false);
  const [assigned,setAssigned]=useState<Assigned>();
  const [history,setHistory]=useState<RunView[]>([]);
  const [error,setError]=useState("");
  const [filter,setFilter]=useViewState("filter","");
  const [limit,more]=useViewState("limit",30);
  const [onlyFailures,setOnlyFailures]=useViewState("failures",false);
  const taskList=mode!=="日历"&&mode!=="长期目标";
  const failed=taskList&&!result&&onlyFailures;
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
  const active=(s:string)=>["queued","asking","need_you","running","paused"].includes(s);
  const actions={...desktop(ctx),grouped:true};
  const rows=new Map([...data.recent,...history].map(r=>[r.id,r]));
  const matches=(id:string|null)=>!filter || id===filter;
  const tasks=oneOffs.filter(t=>mode!=="定时任务"&&matches(t.accountId)&&(failed?t.status==="failed":full||active(t.status)));
  const webWork=(ctx.browser.data?.work??[]).filter(w=>mode!=="定时任务"&&matches(w.account)&&(failed?w.state==="failed":full||liveWork(w)));
  const pending=tasks.filter(t=>active(t.status));
  const past=tasks.filter(t=>!active(t.status));
  const paused=!failed&&(mode==="全部"||!full)?assigned?.paused.filter(p=>matches(p.id))??[]:[];
  const upcoming=queue.filter(r=>!failed&&matches(r.accountId)&&(!full ? ["running","waiting"].includes(r.status) :
    mode==="一次性任务" ? !r.jobId : mode==="定时任务" ? !!r.jobId : true)).slice(0,full?undefined:5);
  const running=upcoming.filter(r=>r.status==="running").length+pending.filter(t=>t.status==="running").length+webWork.filter(w=>w.state==="running").length;
  const scheduled=ctx.scheduled.filter(p=>mode!=="一次性任务"&&matches(p.accountId)&&(!failed||p.error))
    .sort((a,b)=>Number(!!b.error)-Number(!!a.error)||a.plannedAt-b.plannedAt).slice(0,full?undefined:3);
  const repeating=!failed&&(mode==="定时任务"||mode==="全部")?jobs.filter(j=>matches(j.accountId)).sort((a,b)=>Number(b.enabled)-Number(a.enabled)||(a.nextAt??Infinity)-(b.nextAt??Infinity)):[];
  const since=recentRunsSince(data);
  // The review counts completed runs by ended_at. Unscheduled errands and
  // distribution alerts have separate histories and are outside that total.
  const unresolvedFailure=(r:RunView)=>r.status==="failed"&&!r.recovered;
  const done=[...rows.values()].filter(r=>matches(r.accountId) && ["failed","done","stopped","cancelled"].includes(r.status))
    .filter(r=>!result || ((result === "failed" ? unresolvedFailure(r) : r.status === result) && r.endedAt != null))
    .filter(r=>full || (r.endedAt??r.startedAt??r.plannedAt??0)>=since)
    .filter(r=>mode==="一次性任务" ? !r.jobId : mode==="定时任务" ? !!r.jobId : true)
    .filter(r=>!failed || unresolvedFailure(r)).sort((a,b)=>(b.endedAt??0)-(a.endedAt??0));
  const expected = result === "failed" ? data.failed24h : result === "done" ? data.done24h : undefined;
  const changed = !filter && expected != null && expected !== done.length;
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
  const job=jobs.find(j=>j.id===(selected||(showTarget&&target?.kind==="job"?target.id:"")));
  const run=showTarget&&target?.kind==="run"?(queue.find(r=>r.id===target.id)??rows.get(target.id)):undefined;
  const item=showTarget?target?.item:undefined;
  const work=data.cycle?.work.find(w=>showTarget&&target?.id&&(
    target.kind==="content" ? w.contentId===target.id :
    target.kind==="work" ? w.id===target.id :
    target.kind==="run" ? w.runId===target.id : false
  ));
  const dismiss=()=>{show(false);pick("");edit(false)};
  const accountFilter = <select aria-label="筛选工作账号" value={filter} onChange={e=>{
    dismiss(); inspect(""); setFilter(e.target.value);
  }}>
    <option value="">全部账号</option>
    {filter&&!ctx.identities.some(a=>a.id===filter)&&<option value={filter}>原账号不可用</option>}
    {ctx.identities.map(a=><option key={a.id} value={a.id}>{a.handle}</option>)}
  </select>;
  const taskRows=(items:typeof tasks)=>items.map(t=><TaskRow key={t.id}
    title={<button className="plain" title={t.title} onClick={()=>{select(t.threadId);ctx.openChat()}}>{t.title}</button>}
    meta={[ctx.identities.find(a=>a.id===t.accountId)?.handle,ctx.phones.find(p=>p.id===t.phoneId)?.name,when(t.createdAt)].filter(Boolean).join(" · ")}
    tone={t.status==="asking"||t.status==="need_you"?"attention":t.status}
    status={t.status==="queued"?"已排队":t.status==="asking"?"等你回答":t.status==="need_you"?"等你接管":workStatus({skillId:t.publication?"social.publish":"",status:t.status})}
    actions={<>{t.phoneId&&ctx.phones.some(p=>p.id===t.phoneId)&&<button className="plain" onClick={()=>ctx.pip(t.phoneId!)}>查看画面</button>}
      <button className="plain" onClick={()=>{select(t.threadId);ctx.openChat()}}>查看对话</button></>}/>);
  const History = result ? "div" : "details";
  const recover=(r:RunView)=>{
    const phone=ctx.phones.find(p=>p.id===r.phoneId);
    const account=data.accounts.find(a=>a.id===r.accountId);
    const paused=assigned?.paused.find(p=>p.id===r.accountId);
    const next=queue.find(x=>r.jobId&&x.jobId===r.jobId);
    const affected=queue.filter(x=>x.accountId===r.accountId&&x.id!==r.id);
    const taken=ctx.taken.includes(r.phoneId)&&!ctx.remoteControl[r.phoneId];
    return <section className="journey-block" style={{flexBasis:"100%"}}>
      <b>{account?.handle??r.handle} · {phone?.name??"原设备不可用"} · {r.id}</b>
      <p>{uncertainDelivery(r)?"请核对平台记录和手机现场，避免重复操作。":"本次已停止。请先查看失败步骤。"}
        {paused&&"恢复账号只会放行队列，不会重做本次。"}
        {!!affected.length&&" 当前队列中有 "+affected.length+" 项相关任务。"}</p>
      <div className="op-actions"><button className="btn sm" onClick={()=>ctx.trace(r.id)}>执行轨迹</button>
        {phone&&<button className="btn sm" onClick={()=>ctx.pip(phone.id)}>{taken?"继续操作":"检查登录与设备"}</button>}
        {taken&&<button className="btn sm" disabled={acting} onClick={()=>act(()=>loop.takeover(r.phoneId,false),"已交还手机")}>交还 Loop</button>}
        {paused&&account&&<button className="btn sm" disabled={acting} onClick={()=>{
          if(confirm("恢复 "+account.handle+" 和该账号的排队任务？不会重新执行本次失败的任务。")) void act(()=>loop.resumeAccount(account.id),"已恢复账号，本次失败任务未重做");
        }}>恢复账号与队列</button>}
        {r.jobId&&jobs.some(j=>j.id===r.jobId)&&<button className="plain" onClick={()=>{pick(r.jobId!);document.getElementById("progress")?.scrollIntoView()}}>查看周期安排</button>}
      </div>
      {phone&&<details><summary>设备健康与恢复</summary><HealthPanel ctx={ctx} key={phone.id} p={phone}/></details>}
      <small>{next?"同一任务 · "+workStatus(next):taken?"正在接管":paused?"账号已暂停":account?.statusNote||"没有新的排队任务"}</small>
    </section>;
  };
  return <section id="progress" className="day-column" tabIndex={-1}>
    <div className="card op-block">
      <div className="op-heading"><h2>任务与记录</h2>
        {result ? <>
          <small>过去 24 小时 · {result==="failed" ? "失败" : "完成"}{!error && assigned && ` ${done.length} 项`}</small>
          <span className="sp"/>
          {accountFilter}
          <button className="plain" onClick={()=>ctx.go({page:"today",focus:"progress"})}>取消筛选</button>
        </> : failed?<small>仅显示失败记录</small>:<small>{running} 项执行中</small>}
      </div>
      {error && <div className="down" role="alert">{userFacingError(error)} <button className="btn sm" onClick={ctx.refresh}>重试</button><details><summary>查看原因</summary><code>{error}</code></details></div>}
      {!result && <div className="op-heading"><div className="seg">{["近期","全部","一次性任务","定时任务","长期目标","日历"].map(t=>
        <button className={mode===t?"on":""} aria-pressed={mode===t} key={t} onClick={()=>{dismiss();setMode(t)}}>{t==="全部"?"全部任务":t}</button>)}</div>
        {taskList&&<label className="quick-review"><input type="checkbox" checked={failed} onChange={e=>{
          dismiss();inspect("");more(30);setOnlyFailures(e.target.checked);
        }}/>只看失败</label>}
        {mode!=="长期目标" && accountFilter}
      </div>}
      {(showTarget||selected)&&<article className="journey-block journey-target">
          <div className="row2"><b>本次安排</b><span className="sp"/><button className="plain" onClick={dismiss}>收起详情</button></div>
          {item&&<small>{ctx.identities.find(a=>a.id===item.accountId)?.handle??"已移除账号"} · {item.title} · {when(item.at)} 电脑时间 · {item.status==="planned"?"预计执行":item.status==="published"?"已提交":item.status==="scheduled"?"已排期":item.status==="draft"?"草稿":item.status==="failed"?"失败":"执行记录"}</small>}
          {job?<><b>{job.handle} · {skillTitle(job.skillId)}</b>
            <div>{schedText(job.schedule)} · {ctx.phones.find(p=>p.id===job.phoneId)?.timezone} · {!job.enabled?"已暂停":job.nextAt?"下次 "+when(job.nextAt)+" 电脑时间":"等待调度"}</div>
            <div className="op-actions">{origin(job.originThread,job.id)}
              <button className="btn sm" onClick={()=>edit(true)}>修改时间</button>
              <button className="btn sm" disabled={acting} onClick={()=>act(()=>loop.setJobEnabled(job.id,!job.enabled),job.enabled?"已暂停":"已恢复")}>{job.enabled?"暂停此项":"恢复此项"}</button>
            </div>
            {editing&&<ScheduleSheet job={job} onClose={()=>edit(false)} onSave={async s=>{await loop.setJobSchedule(job.id,s);ctx.refresh()}}/>}
          </>:run?<><OutcomeCard ctx={ctx} run={run} work={work}/>
            <b>{run.handle} · {skillTitle(run.skillId)} · {workStatus(run)}</b>
            {run.status==="failed"&&!run.recovered&&"error" in run?recover(run):null}
          </>:work?<CycleCard w={work} actions={actions}/>:item&&target?.kind==="content"&&target.id?
            <ContentRecord ctx={ctx} tick={tick} id={target.id} accountId={item.accountId}/>:!assigned?"正在读取安排…":
            <small>{item?"仅有日历记录，当前没有可操作的任务。":"原任务已结束、移除或暂时无法读取。"}</small>}
      </article>}
      {failed&&assigned&&!error&&!webWork.length&&!done.length&&!scheduled.length&&!past.length&&<p className="dim">当前范围暂无失败记录 <button className="plain" onClick={()=>setOnlyFailures(false)}>清除状态筛选</button></p>}
      {mode==="日历" ? <Calendar ctx={ctx} filter={filter}/> : mode==="长期目标" ? <Follow data={data} actions={actions} goalsOnly/> : <>
        {!result && <>
        {!assigned&&!error&&<p role="status">正在读取任务…</p>}
        <WebTasks ctx={ctx} items={webWork}/>
        {assigned&&!error&&!failed&&!webWork.length&&!tasks.length&&!paused.length&&!scheduled.length&&!upcoming.length&&!repeating.length&&!done.length&&
          <p className="dim">{filter?"这个账号在当前范围内没有任务。":"当前范围没有任务。"}{filter?<button className="plain" onClick={()=>setFilter("")}>查看全部账号</button>:<button className="plain" onClick={()=>ctx.openChat()}>去对话安排任务</button>}</p>}
        <TaskGroup label="需要处理" count={paused.length}>
          {paused.map(p=><TaskRow key={p.id} title={<AccountLink ctx={ctx} id={p.id} label={p.handle}/>} meta={p.note} status="已暂停" tone="failed"
            actions={<button className="btn sm" disabled={acting} onClick={()=>{
              if(confirm("恢复 "+p.handle+" 和排队中的任务？不会重做此前失败的任务。"))void act(()=>loop.resumeAccount(p.id),p.handle+" 已恢复");
            }}>恢复这个号</button>}/>)}
        </TaskGroup>
        <TaskGroup label="进行中与排队" count={pending.length+upcoming.length}>
          {taskRows(pending)}
          {upcoming.map(r=><TaskRow key={r.id} title={skillTitle(r.skillId)}
            meta={<><AccountLink ctx={ctx} id={r.accountId} label={r.handle||r.phoneId}/> {when(r.startedAt??r.plannedAt)}</>}
            status={r.held?"已暂停":r.blocked?"受阻":workStatus(r)} tone={r.blocked?"failed":r.status}
            detail={!r.held&&r.blocked}
            actions={<>{origin(r.originThread,r.jobId??r.id,r.startedAt??r.plannedAt??undefined)}
              {(r.status==="queued"||r.status==="yielded")&&<button className="btn sm" disabled={acting} onClick={()=>act(()=>loop.holdRun(r.id,!r.held),r.held?"已恢复排队":"已暂停")}>{r.held?"继续":"暂停"}</button>}
              {r.status!=="running"&&<button className="btn sm" disabled={acting} onClick={()=>{
                const label=r.blocked?"移除这条受阻记录？":"取消这条排队任务？";
                if(confirm(label)) void act(()=>loop.cancelRun(r.id),r.blocked?"已移除受阻记录":"已取消任务");
              }}>{r.blocked?"移除":"取消"}</button>}
              <button className="plain" onClick={()=>r.status==="running"?ctx.trace(r.id):ctx.go({page:"today",focus:"progress",task:{kind:"run",id:r.id}})}>{r.status==="running"?"查看进度":"管理"}</button></>}/>)}
        </TaskGroup>
        <TaskGroup label="分发排期" count={scheduled.length}>
          {scheduled.map(p=><TaskRow key={p.id} title={p.title}
            meta={<><AccountLink ctx={ctx} id={p.accountId} label={ctx.identities.find(a=>a.id===p.accountId)?.handle||"已移除账号"}/> {publishLabel(p.plannedAt,p.publishZone)}</>}
            status={p.error?"未执行":"已排期"} tone={p.error?"failed":""}
            detail={p.error&&<>{userFacingError(p.error)} <details><summary>查看原因</summary><code>{p.error}</code></details></>}
            actions={<><button className="plain" onClick={()=>ctx.go({page:"space",id:"broadcast",tab:"log",task:{kind:"schedule",id:p.id},focus:"schedule-"+p.id})}>分发记录</button>
              <button className="btn sm" disabled={acting} onClick={()=>{
                if(confirm(p.error?"移除此失败记录？":"取消这条定时发布？"))void act(()=>loop.cancelScheduledPost(p.id),p.error?"已移除":"已取消排期")
              }}>{p.error?"移除记录":"取消排期"}</button></>}/>)}
        </TaskGroup>
        <TaskGroup label="定时安排" count={repeating.length}>
          {repeating.map(j=><TaskRow key={j.id} title={skillTitle(j.skillId)}
            meta={<><AccountLink ctx={ctx} id={j.accountId} label={j.handle}/> {schedText(j.schedule)}{j.enabled&&j.nextAt?" · 下次 "+when(j.nextAt):""}</>}
            status={j.enabled?"已开启":"已暂停"}
            actions={<>{origin(j.originThread,j.id)}<button className="plain" onClick={()=>{dismiss();pick(j.id);document.getElementById("progress")?.scrollIntoView()}}>管理安排</button></>}/>)}
        </TaskGroup>
        <TaskGroup key={mode+past.some(t=>t.status==="failed")} label="已结束的一次性任务" count={past.length} collapsed={mode==="全部"&&!past.some(t=>t.status==="failed")}>
          {taskRows(past)}
        </TaskGroup>
        </>}
        {result && !error && !assigned && <p role="status">正在读取执行记录…</p>}
        {result && !error && assigned && changed && <p role="status">回顾显示 {expected} 项，当前查到 {done.length} 项。<button className="plain" onClick={ctx.refresh}>刷新回顾</button></p>}
        {result && !error && assigned && !changed && !done.length && <p role="status">当前范围没有匹配的执行记录</p>}
        {(result ? !error && !!assigned && done.length>0 : done.length>0 || !full&&!failed) && <History key={mode+failed} className="task-history" open={result ? undefined : failed||full&&mode!=="全部"}>
          {!result && <summary>{full ? "历史记录" : "最近 24 小时"} · {!failed&&<>{done.filter(x=>x.status==="done").length} 项执行完成，</>}{done.filter(x=>x.status==="failed"&&!x.recovered).length} 项失败{done.some(x=>x.recovered) ? `，${done.filter(x=>x.recovered).length} 项已恢复` : ""}</summary>}
          {done.slice(0,limit).map(r=><div key={r.id} data-row={r.id} className="op-line run-record">
            <div className="run-info">
              <div className="run-identity">
                <button className="plain" onClick={()=>ctx.trace(r.id)} title="查看执行轨迹">{skillTitle(r.skillId)}</button>
                <AccountLink ctx={ctx} id={r.accountId} label={r.handle || r.phoneId}/>
                <small>{when(r.endedAt ?? r.startedAt)}</small>
                {origin(r.originThread,r.jobId ?? r.id,r.startedAt ?? r.plannedAt ?? undefined)}
              </div>
              <div className={r.status==="failed"&&!r.recovered?"down":"dim"}>
                {data.cycle?.work.some(w=>w.runId===r.id&&w.verification)?"已核实公开":workStatus(r)}
                {r.status==="failed"&&!r.recovered&&<b>{uncertainDelivery(r)?" · 结果待核对，请勿重复提交":" · 本次已停止，恢复账号不会重做"}</b>}
                {r.error && <> · {userFacingError(r.error)} <details><summary>查看原因</summary><code>{r.error}</code></details></>}
              </div>
            </div>
            {(r.status==="done" || r.status==="failed") && <div className="op-actions">
              <button className="plain" onClick={()=>ctx.go({page:"today",focus:"progress",reviewResult:r.status==="failed"?"failed":"done",task:{kind:"run",id:r.id}})}>查看结果</button>
            </div>}
            {r.status==="failed"&&!r.recovered && <div className="op-actions">
              {r.jobId && jobs.some(j=>j.id===r.jobId && j.enabled) &&
              !uncertainDelivery(r) && !r.skillId.endsWith(".reply_comments") && !queue.some(x=>x.jobId===r.jobId) &&
              !assigned?.paused.some(x=>x.id===r.accountId) && <button className="btn sm" disabled={acting} onClick={()=>{
                if(confirm("按当前周期任务的参数和审核方式，再执行一次「"+skillTitle(r.skillId)+"」？")) void act(()=>loop.runJob(r.jobId!),"已排队，等待执行");
              }}>再执行一次</button>}
              <button className="btn sm" aria-expanded={recovery===r.id} onClick={()=>inspect(recovery===r.id?"":r.id)}>恢复与管理</button>
            </div>}
            {recovery===r.id&&recover(r)}
          </div>)}
          {done.length>limit && <button className="btn sm" onClick={()=>more(limit+30)}>查看更多</button>}
        </History>}
      </>}
    </div>
    {ctx.phones.length>0&&<details><summary>手机与素材动态</summary><DeviceSignals ctx={ctx} tick={tick}/></details>}
    {!result && !failed && !filter && (!full || mode==="全部") && <Follow data={data} actions={actions}/>}
  </section>;
}
