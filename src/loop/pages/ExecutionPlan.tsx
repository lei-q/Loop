import {useEffect, useRef, useState} from "react";
import {loop, skillTitle, type JobTask, type MessageView, type SkillCard, schedText, TRUST} from "../api";
import type {Ctx} from "../LoopApp";
import {packageOf,recordOrigin,when} from "../operations";
import {reload, adjustPlan} from "./chatStore";
import {AccountLink} from "../ui/AccountLink";
import { UserError } from "../ui/developerMode";

function first(schedule:string, zone:string, offset?:number) {
  if(schedule==="manual") return "确认后只执行一次";
  if(schedule.startsWith("every ")) return "确认后开始首轮，之后按间隔执行";
  if(!schedule.startsWith("at ")) return "无法确定执行时间";
  const slots=schedule.slice(3).split(" ")[0].split(",").map(t=>t.padStart(5,"0")).sort();
  try {
    const time=offset==null ? new Date().toLocaleTimeString("en-GB",{timeZone:zone,hour:"2-digit",minute:"2-digit",hourCycle:"h23"})
      : new Date(Date.now()+offset*60000).toISOString().slice(11,16);
    const label=offset==null ? zone : zone+"（调度按固定 UTC"+(offset>=0?"+":"")+(offset/60)+"）";
    const next=slots.find(t=>t>time);
    return (next?"今天 "+next:"明天 "+slots[0])+" · "+label;
  } catch { return "下一个计划时段 · 手机当地时间"; }
}

// Assignment cards describe only parameters actually accepted by the scheduler.
// A one-off uses a run, never overwrites a repeating job with 'manual'.
export function ExecutionPlan({ctx,message,thread,request}:{ctx:Ctx;message:MessageView;thread:string;request:string}) {
  const action=message.action!;
  const [catalog,setCatalog]=useState<{skills:SkillCard[]; jobs:JobTask[]}>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [extra,setExtra]=useState(()=>localStorage.getItem("loop.execution."+message.id+".extra")==="true");
  const key="loop.execution."+message.id;
  const [cancelled,cancel]=useState(()=>localStorage.getItem(key)==="cancelled");
  const [submitted]=useState<string[]>(()=>JSON.parse(localStorage.getItem(key+".steps") || "[]"));
  const [receipts,setReceipts]=useState(action.submissions??[]);
  const [done,finish]=useState(!!action.done);
  useEffect(()=>{
    if(done || cancelled){
      if(done)loop.assigned(null,null).then(a=>setCatalog({jobs:a.jobs,skills:[]})).catch(()=>setCatalog(undefined));
      return;
    }
    Promise.all([loop.skills(""),loop.assigned(null,null)]).then(([skills,assigned])=>setCatalog({skills,jobs:assigned.jobs})).catch(e=>setError(String(e)));
  },[done,cancelled,ctx.today]);
  const planRef=useRef<HTMLElement>(null);
  useEffect(()=>{
    const node=planRef.current, list=node?.closest(".msgs");
    if(!catalog || !node || !list || node.closest(".msg")!==list.lastElementChild)return;
    if(node.getBoundingClientRect().top < list.getBoundingClientRect().bottom) {
      node.scrollIntoView({block:node.offsetHeight+32>list.clientHeight?"start":"nearest"});
    }
  },[catalog]);
  if(cancelled || action.cancelled) return <p className="dim">{submitted.length ? "已取消剩余步骤，已执行的安排保持不变" : "已取消计划"}</p>;
  if(done || action.done){
    const refs=action.submissions?.length?action.submissions:receipts;
    return <section className="execution card op-block">
      <b className="up">计划已提交</b>
      {(action.kind==="plan"?action.steps??[]:[action]).map((step,i)=>{
        const ref=refs.find(r=>r.stepId===step.accountId+"/"+step.skillId);
        const job=catalog?.jobs.find(j=>j.id===ref?.id);
        const a=ctx.today?.accounts.find(a=>a.id===step.accountId);
        const zone=ctx.phones.find(p=>p.id===a?.phoneId)?.timezone;
        const schedule=step.schedule||job?.schedule;
        return <div key={i} className="plan-step">
          <b>{a?.handle??"账号不可用"} · {skillTitle(step.skillId??"")}</b>
          <div>{ref?.once?"仅这一次":schedule?schedText(schedule):"时间待确认"} {zone} · {!ref?"没有可定位的回执":ref.once?"已提交，查看执行状态":job&&!job.enabled?"已暂停":job?.nextAt?"下次 "+when(job.nextAt)+"（电脑时间）":"等待调度"}</div>
          {ref&&<button className="btn sm" onClick={()=>ctx.go({page:"today",focus:"progress",task:{kind:ref.once?"run":"job",id:ref.id}})}>查看本次安排</button>}
          {a&&<button className="plain" onClick={()=>ctx.go({page:"acct",id:a.id,tab:"jobs"})}>查看账号执行</button>}
        </div>
      })}
      {!refs.length&&<button className="plain" onClick={()=>ctx.go({page:"today",focus:"progress"})}>查看任务与记录</button>}
    </section>;
  }
  const steps=(action.kind==="plan" ? action.steps ?? [] : [action]).map(step=>{
    const a=ctx.today?.accounts.find(x=>x.id===step.accountId);
    const p=ctx.phones.find(x=>x.id===a?.phoneId);
    const browse=ctx.sma.specs.find(x=>x.platform==="xhs" && x.browse && x.intent==="browse" && "sma."+x.id===step.skillId);
    const skill=catalog?.skills.find(x=>x.id===step.skillId);
    const job=catalog?.jobs.find(x=>x.skillId===step.skillId && x.accountId===a?.id);
    const schedule=step.schedule || job?.schedule || skill?.schedule || "";
    const trust=job?.trust ?? skill?.trust ?? "confirm";
    const invalid=!a || !p ? "请先核对账号和设备" : !skill ? "当前流程不可用" :
      browse && (!Number.isInteger(step.runSeconds) || step.runSeconds!<10 || step.runSeconds!>1800) ? "请核对纯浏览时长" :
      skill.app && packageOf(a.platform)!==skill.app ? "流程与目标应用不符" :
      skill.id.endsWith(".publish") ? "请先在内容页核对素材并确认发布" :
      skill.params?.some(f=>f.required && !f.default) ? "需要补充流程参数，请在账号的「运营」中设置" :
      !/^(manual|(every [1-9]\d*[smhd]|at (?:[01]?\d|2[0-3]):[0-5]\d(,(?:[01]?\d|2[0-3]):[0-5]\d)*)( jitter \d+[smhd])?)$/.test(schedule) ? "执行时间未识别" : "";
    const detail=step.guidedDetail?.trim();
    const param=step.skillId==="xhs.warmup"?"topics":step.skillId==="xhs.reply_comments"?"limit":step.skillId==="xhs.read_stats"?"notes":"";
    const params=param && detail?{[param]:detail}:null;
    return {a,p,skill,schedule,trust,invalid,job,params,browse,seconds:step.runSeconds,id:step.accountId+"/"+step.skillId};
  });
  const instruction=request.split("\n\n【关联资料")[0];
  const allRequested=/(?:全部|所有|每个|每一个|各个).{0,8}(?:账号|帐号|号)/.test(instruction);
  const omitted=ctx.today?.accounts.filter(a=>!steps.some(x=>x.a?.id===a.id) &&
    (instruction.includes(a.handle) || (allRequested && steps.some(x=>x.skill?.app===packageOf(a.platform))))) ?? [];
  const calendarRule=/每周|每个月|每月|工作日|周末/.test(instruction);
  const conditional=/涉及|价格|如果|除非|普通问题|仅限|只回|先问我|遇到/.test(instruction);
  const fixed=steps.some(s=>s.schedule.startsWith("at "));
  const ready=catalog && !calendarRule && steps.length>0 && !steps.some(x=>x.invalid) && new Set(steps.map(x=>x.id)).size===steps.length;
  const decide = async (discard: boolean) => {
    if (busy || (!discard && !ready)) return;
    setBusy(true);
    setError("");
    try {
      const refs = await loop.confirmPlan({
        threadId: thread, messageId: message.id, cancel: discard, extra, prior: submitted,
        steps: discard ? [] : steps.map(({id, a, skill, schedule, trust, job}) => ({
          id, phoneId: a!.phoneId, handle: a!.handle, schedule, trust,
          version: skill!.version, jobParams: job?.params ?? null,
        })),
      });
      if (discard) cancel(true);
      else {
        setReceipts(refs);
        finish(true);
        for (const ref of refs) {
          try { recordOrigin(ref.id, thread, ref.at); }
          catch (error) { console.warn("任务来源缓存不可用", error); }
        }
      }
      void reload(thread);
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); ctx.refresh(); }
  };
  return <section ref={planRef} className="execution card op-block">
    <div className="plan-kicker">待核对 · {submitted.length ? "已提交 "+submitted.length+" 项" : "尚未执行"}</div>
    <h3>执行计划 · {steps.length} 项</h3>
    {catalog ? steps.map(({a,p,skill,schedule,trust,invalid,id,job,params,browse,seconds},i)=><div className="plan-step" key={i}>
      <b>{steps.length>1 && (i+1)+". "}{browse ? "SMA 纯浏览 · 每次 "+seconds+" 秒" : skill?.title || "流程待确认"}</b>
      <div>{a ? <AccountLink ctx={ctx} id={a.id} label={a.handle}/> : "账号待确认"}{p && " · "+p.name}</div>
      {invalid ? <div className="down">{invalid}</div> : <>
        <div>{schedule==="manual" ? "仅本次" : schedText(schedule)} · {first(schedule,p!.timezone,p!.timezoneOffsetMin)}
          {schedule.includes(" jitter ") && "，随机顺延 "+schedule.split(" jitter ")[1]}</div>
        {params && <div>{params.topics?"搜索话题 · "+params.topics:"每次最多 "+(params.limit||params.notes)+" 条"}</div>}
        {job && schedule!=="manual" && <small>将更新并启用已有安排，其他参数沿用原设置。</small>}
        {browse ? <small>仅浏览首页，不搜索、不点赞、不关注。</small> : skill!.id==="xhs.warmup" && <small>{["like","follow"].map(k=>{
          const enabled=schedule!=="manual" && /^(true|yes|y|on|1|是|要|开|开启|好)$/i.test(String(job?.params?.[k]??"").trim());
          return (k==="like"?"点赞":"关注")+(enabled?"开启":"关闭");
        }).join(" · ")}。{(params?.topics || (schedule!=="manual" && job?.params?.topics))?"按流程概率搜索前三个话题之一。":"仅浏览首页。"}</small>}
        {!browse && skill!.commits.length>0 && <div>审核方式 · {schedule==="manual"?"依现有流程权限":TRUST[trust] ?? trust}</div>}
        {submitted.includes(id) && <b className="up">已提交</b>}
      </>}
    </div>):"正在核对可用流程…"}
    {omitted.length>0 && <p className="down">这些账号没有列入计划：{omitted.map(x=>x.handle).join("、")}。请核对工作范围。</p>}
    {calendarRule && <p className="down">当前流程只支持每天定点或间隔执行，不能限制到指定星期或月份。请调整计划。</p>}
    {conditional && <p className="down">原要求包含附加条件。该计划只能设置流程和频率，无法新增分情况处理的规则。请先在账号的人设与记忆中核对规则。</p>}
    {fixed && <label><input type="checkbox" disabled={busy || !!submitted.length} checked={extra} onChange={e=>setExtra(e.target.checked)}/> 定点任务现在额外执行一次</label>}
    <p className="dim">仅执行以上流程，未列出的附加要求不会生效。时间受设备作息和排队影响，调用模型可能产生费用。</p>
    {instruction && <details><summary>对照原要求</summary>{instruction}</details>}
    {error && <p className="down"><UserError error={error} /></p>}
    <div className="op-actions">
      <button className="btn sm pri" disabled={!ready || busy} onClick={()=>void decide(false)}>{busy?"提交中…":submitted.length?"继续未提交项":"确认执行"}</button>
      <button className="btn sm" disabled={busy || !!submitted.length} onClick={()=>{adjustPlan(request); document.querySelector<HTMLTextAreaElement>(".cc textarea")?.focus()}}>调整计划</button>
      <button className="btn sm gh" disabled={busy} onClick={()=>void decide(true)}>取消</button>
    </div>
  </section>;
}
