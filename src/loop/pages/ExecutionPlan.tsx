import {useEffect, useRef, useState} from "react";
import {loop, type JobTask, type MessageView, type SkillCard, schedText, TRUST} from "../api";
import type {Ctx} from "../LoopApp";
import {packageOf,recordOrigin} from "../operations";
import {reload, adjustPlan} from "./chatStore";
import {AccountLink} from "../ui/AccountLink";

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
  const [accepted,accept]=useState(false);
  const key="loop.execution."+message.id;
  const [cancelled,cancel]=useState(()=>localStorage.getItem(key)==="cancelled");
  const [submitted,mark]=useState<string[]>(()=>JSON.parse(localStorage.getItem(key+".steps") || "[]"));
  const [done,finish]=useState(!!action.done);
  useEffect(()=>{
    if(done || cancelled) return;
    Promise.all([loop.skills(""),loop.assigned(null,null)]).then(([skills,assigned])=>setCatalog({skills,jobs:assigned.jobs})).catch(e=>setError(String(e)));
  },[done,cancelled]);
  const planRef=useRef<HTMLElement>(null);
  useEffect(()=>{
    const node=planRef.current, list=node?.closest(".msgs");
    if(!catalog || !node || !list || node.closest(".msg")!==list.lastElementChild)return;
    if(node.getBoundingClientRect().top < list.getBoundingClientRect().bottom) {
      node.scrollIntoView({block:node.offsetHeight+32>list.clientHeight?"start":"nearest"});
    }
  },[catalog]);
  if(cancelled) return <p className="dim">{submitted.length ? "已取消剩余步骤，已执行的安排保持不变" : "已取消计划"}</p>;
  if(done || action.done) return <button className="plain up" onClick={()=>ctx.go({page:"today",focus:"progress"})}>计划已提交 · 查看任务与记录 </button>;
  const steps=(action.kind==="plan" ? action.steps ?? [] : [action]).map(step=>{
    const a=ctx.today?.accounts.find(x=>x.id===step.accountId);
    const p=ctx.phones.find(x=>x.id===a?.phoneId);
    const browse=ctx.sma.specs.find(x=>x.platform==="xhs" && x.browse && x.intent==="browse" && "sma."+x.id===step.skillId);
    const skill=catalog?.skills.find(x=>x.id===(browse?"xhs.warmup":step.skillId));
    const job=catalog?.jobs.find(x=>x.skillId===step.skillId && x.accountId===a?.id);
    const schedule=step.schedule || job?.schedule || skill?.schedule || "";
    const trust=job?.trust ?? skill?.trust ?? "confirm";
    const invalid=!a || !p ? "请先核对账号和设备" : !skill ? "当前流程不可用" :
      browse && (!Number.isInteger(step.runSeconds) || step.runSeconds!<10 || step.runSeconds!>1800) ? "请核对纯浏览时长" :
      skill.app && packageOf(a.platform)!==skill.app ? "流程与目标应用不符" :
      skill.id.endsWith(".publish") ? "请先在内容页核对素材并确认发布" :
      skill.params?.some(f=>f.required && !f.default) ? "需要补充流程参数，请在账号工作记录中设置" :
      !/^(manual|(every [1-9]\d*[smhd]|at (?:[01]?\d|2[0-3]):[0-5]\d(,(?:[01]?\d|2[0-3]):[0-5]\d)*)( jitter \d+[smhd])?)$/.test(schedule) ? "执行时间未识别" : "";
    const detail=action.kind==="assign"?action.guidedDetail?.trim():"";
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
  const submit=async()=>{
    if(!ready || busy || !accepted) return;
    setBusy(true);setError("");
    const sent=[...submitted];
    try {
      localStorage.setItem(key+".extra",String(extra));
      for(const {a,skill,schedule,trust,id,params,job,browse,seconds} of steps){
        if(sent.includes(id)) continue;
        const started=Date.now();
        const ref=schedule==="manual"
          ? await loop.runSkillNow(skill!.id,a!.phoneId,a!.id,browse?{run_seconds:String(seconds)}:params??{})
          : browse ? await loop.assign(a!.id,"sma."+browse.id,schedule,null,{run_seconds:seconds},extra && schedule.startsWith("at "))
          : await loop.assign(a!.id,skill!.id,schedule,trust,params?{...job?.params,...params}:null,extra && schedule.startsWith("at "));
        sent.push(id); mark([...sent]); localStorage.setItem(key+".steps",JSON.stringify(sent));
        if(ref) recordOrigin(ref,thread,started);
      }
      await loop.actionDone(message.id);
      finish(true);void reload(thread);
    } catch(e){setError(String(e))} finally {setBusy(false);ctx.refresh()}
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
    {fixed && <label><input type="checkbox" disabled={busy || !!submitted.length} checked={extra} onChange={e=>{setExtra(e.target.checked);accept(false)}}/> 定点任务现在额外执行一次</label>}
    <p className="dim">仅执行以上流程，未列出的附加要求不会生效。时间受设备作息和排队影响，调用模型可能产生费用。</p>
    {instruction && <details><summary>对照原要求</summary>{instruction}</details>}
    <label><input type="checkbox" disabled={busy} checked={accepted} onChange={e=>accept(e.target.checked)}/> 已核对目标、时间和实际执行范围</label>
    {error && <p className="down">{error}</p>}
    <div className="op-actions">
      <button className="btn sm pri" disabled={!ready || !accepted || busy} onClick={submit}>{busy?"提交中…":submitted.length?"继续未提交项":"确认执行"}</button>
      <button className="btn sm" disabled={busy || !!submitted.length} onClick={()=>{adjustPlan(request);accept(false); document.querySelector<HTMLTextAreaElement>(".cc textarea")?.focus()}}>调整计划</button>
      <button className="btn sm gh" disabled={busy} onClick={()=>{localStorage.setItem(key,"cancelled");cancel(true);void reload(thread)}}>取消</button>
    </div>
  </section>;
}
