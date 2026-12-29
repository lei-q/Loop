import { useEffect, useRef, useState, type ReactNode } from "react";
import type { MissingReceipt } from "./storage";
import { useViewState } from "../sdk";
import type { BrowserJob, BrowserResult, Distribution, PublishRecord, ScheduledPost, SpaceProps } from "../sdk";

type Publisher=NonNullable<SpaceProps["publish"]>;
type Status=Awaited<ReturnType<Publisher["status"]>>;
type Sample={status?:Status;error?:string};
type Row={
  id:string; original?:Distribution; at:number; title:string;
  missing?:MissingReceipt; job?:PublishRecord; web?:BrowserJob; result?:BrowserResult; plan?:ScheduledPost;
};
const labels: Record<Status["state"],string>={
  running:"执行中",asking:"等待回复",need_you:"需要接管",paused:"已暂停",done:"待核实公开",failed:"执行失败",stopped:"已停止",
};
function outcome(row:Row, sample?:Sample) {
  if(row.missing)return "提交结果未知";
  if(row.job?.failure)return "执行失败";
  if(row.plan)return row.plan.error?"排期失败":"已排期";
  if(row.web)return "待网页发布";
  if(row.job?.verification)return "已核实公开";
  if(row.result)return row.result.link?"已记录链接":"待补链接";
  if(sample?.error)return "读取失败";
  if(sample?.status)return labels[sample.status.state];
  return row.job?.submitted?"待核实公开":"读取中";
}
const attention=new Set(["提交结果未知","排期失败","读取失败","执行失败","需要接管","等待回复","待网页发布","待补链接","已暂停","待核实公开"]);

function Delivery({job,publish,sample,retry}:{job:PublishRecord;publish:Publisher;sample?:Sample;retry:()=>void}) {
  const phase=outcome({job,id:job.taskId,at:job.submittedAt,title:job.label},sample);
  const detail=job.failure||job.verification||sample?.error||sample?.status?.detail;
  return <div className="bc-log-row">
    <div><b>{job.label}</b>
      <small className={attention.has(phase)?"error":undefined}>{new Date(job.submittedAt).toLocaleString()} · {phase}</small>
      {detail && <div className="bc-evidence">{detail}</div>}
      {phase==="执行失败" && <small>请先核对平台记录，避免重复发布。</small>}
    </div>
    {sample?.error && <button className="btn sm" onClick={retry}>重试读取</button>}
    {job.threadId && <button className="btn sm" onClick={()=>publish.openThread(job.threadId)}>查看对话</button>}
  </div>;
}

function Batch({rows,publish,insights,navigation,web,result,plan,index,account}:Props & {rows:Row[];index:number}) {
  const batchKey=rows[0].original?.id??rows[0].id;
  const [onlyIssues,filter]=useViewState("issues:"+batchKey,false);
  const [samples,set]=useState<Record<string,Sample>>({});
  const [attempt,retry]=useState(0);
  const current=useRef(publish);
  current.current=publish;
  const jobs=rows.flatMap(r=>r.job && !r.web && !r.result && !r.job.verification && !r.job.failure && r.job.threadId ? [r.job]:[]);
  const key=JSON.stringify(jobs.map(j=>[j.taskId,j.threadId]));
  useEffect(()=>{
    let stopped=false;
    const timers:number[]=[];
    async function read(job:PublishRecord){
      try{
        const status=await current.current.status(job);
        if(stopped)return;
        set(s=>({...s,[job.taskId]:{status}}));
        if(!["done","failed","stopped"].includes(status.state))timers.push(window.setTimeout(()=>void read(job),2500));
      }catch(error){
        if(!stopped)set(s=>({...s,[job.taskId]:{error:String(error)}}));
      }
    }
    jobs.forEach(j=>void read(j));
    return ()=>{stopped=true;timers.forEach(t=>window.clearTimeout(t))};
  },[key,attempt]);
  const counts=new Map<string,number>();
  const phase=(row:Row)=>outcome(row,samples[row.id]);
  for(const r of rows)counts.set(phase(r),(counts.get(phase(r))??0)+1);
  const issues=rows.filter(r=>attention.has(phase(r)));
  const first=rows[0];
  const accounts=new Set(rows.map(r=>r.missing?.accountId || r.job?.accountId || r.plan?.accountId || r.web?.post.accountIds[0] || r.result?.binding || r.id));
  const original=first.original;
  const hasPending=rows.some(r=>r.missing || r.job?.failure || r.web || r.result&&!r.result.link || r.plan || insights?.verification?.some(v=>v.taskId===r.id));
  const [open,expand]=useViewState("open:"+batchKey,index===0||hasPending);
  const focus=rows.some(r=>r.plan && r.id===insights?.scheduleId);
  useEffect(()=>{if(focus){expand(true);filter(false)}},[focus]);
  return <section className="bc-log bc-batch">
    <div className="bc-batch-head">
      <button className="bc-batch-title" aria-expanded={open} onClick={()=>expand(!open)}>
        <b>{original?.title || first.title || "未命名原稿"}</b>
        <span>{accounts.size} 个账号{accounts.size!==rows.length?" · "+rows.length+" 项":""}{first.at>0?" · "+(first.plan?"计划 ":"")+new Date(first.at).toLocaleString():""}</span>
      </button>
      <div className="bc-counts">{[...counts].map(([label,n])=><span key={label} className={attention.has(label)?"bc-caution":undefined}>{label} {n}</span>)}</div>
      {issues.length>0 && issues.length<rows.length && <button className="bc-link" onClick={()=>{filter(!onlyIssues);expand(true)}}>{onlyIssues?"查看全部":"仅看待处理"}</button>}
      {original && navigation?.distribution && rows.some(r=>r.job||r.result) && <button className="bc-link" onClick={()=>navigation.distribution?.(original.id)}>查看运营数据</button>}
      <button className="bc-link" aria-expanded={open} onClick={()=>expand(!open)}>{open?"收起":"展开"}</button>
    </div>
    <div hidden={!open}>
      {(onlyIssues && issues.length && issues.length<rows.length?issues:rows).map(r=><div className="bc-record" data-row={r.id} key={r.id}>
        {r.missing?<div className="bc-log-row">
          <div><b>{r.missing.label}</b><small className="error">{new Date(r.at).toLocaleString()} · 提交结果未知 · {r.missing.reason}</small>
            <small>请先核对平台记录，确认没有提交后再试。</small></div>
          <button className="btn sm" onClick={()=>account(r.missing!.accountId)}>查看账号</button>
        </div>:r.plan?plan(r.plan):r.web?web(r.web):r.result?result(r.result):r.job?
          <Delivery job={r.job} publish={publish} sample={samples[r.id]} retry={()=>retry(n=>n+1)}/>:null}
        {insights?.verification?.find(v=>v.taskId===r.id)?.card}
      </div>)}
    </div>
  </section>;
}

type Props={
  missing:MissingReceipt[]; account:(id:string)=>void; log:PublishRecord[]; publish:Publisher; insights:SpaceProps["insights"]; navigation:SpaceProps["navigation"];
  web:(j:BrowserJob)=>ReactNode; result:(r:BrowserResult)=>ReactNode; plan:(p:ScheduledPost)=>ReactNode;
};

export function Records(props:Props) {
  const {publish,insights,log}=props;
  const [history,save]=useState<PublishRecord[]>();
  const [error,fail]=useState(false);
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    let active=true;
    fail(false);
    (publish.history?.()??Promise.resolve([])).then(h=>{if(active)save(h)}).catch(()=>{if(active)fail(true)});
    return ()=>{active=false};
  },[attempt]);
  const tasks=new Map<string,Row>();
  for(const job of [...(history??[]),...log]){
    const previous=tasks.get(job.taskId);
    const merged={...previous?.job,...job};
    tasks.set(job.taskId,{id:job.taskId,original:job.distribution??previous?.original,title:job.label,at:job.submittedAt,job:merged});
  }
  for(const web of publish.browserJobs??[]){
    const previous=tasks.get(web.task);
    tasks.set(web.task,{...previous,id:web.task,original:web.post.distribution??previous?.original,title:web.post.title||web.post.body.slice(0,60),at:previous?.at??0,web});
  }
  for(const result of publish.browserResults??[]){
    const previous=tasks.get(result.task);
    tasks.set(result.task,{...previous,id:result.task,original:result.distribution??previous?.original,title:result.title,at:result.submittedAt,result,web:undefined});
  }
  for(const plan of publish.scheduled)tasks.set(plan.id,{id:plan.id,original:plan.distribution,title:plan.title,at:plan.plannedAt,plan});
  props.missing.forEach((missing,i)=>{
    const id="missing:"+missing.submittedAt+":"+i;
    tasks.set(id,{id,original:missing.distribution,title:missing.label,at:missing.submittedAt,missing});
  });
  const groups=new Map<string,Row[]>();
  const priority=(r:Row)=>r.web?0:r.missing||r.plan?.error?1:r.plan?2:3;
  for(const row of [...tasks.values()].sort((a,b)=>priority(a)-priority(b)||(a.plan?a.at-b.at:b.at-a.at))){
    const id=row.original?"original:"+row.original.id:"task:"+row.id;
    if(!groups.has(id))groups.set(id,[]);
    groups.get(id)!.push(row);
  }
  const other=insights?.verification?.filter(v=>!v.taskId||!tasks.has(v.taskId))??[];
  return <>
    {error?<p role="alert">历史记录读取失败，当前仅显示已获取的记录。<button className="btn sm" onClick={()=>retry(n=>n+1)}>重试</button></p>:
      !history?<p role="status">正在读取历史记录…</p>:null}
    {other.map(v=>v.card)}
    {[...groups].map(([id,rows],index)=><Batch key={id} {...props} rows={rows} index={index}/>)}
    {!error && history && !groups.size && !other.length && <div className="bc-empty">暂无发布记录</div>}
  </>;
}
