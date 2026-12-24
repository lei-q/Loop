import {useEffect, useState} from "react";
import {loop, skillTitle, schedText, type SkillCard} from "../api";
import type {Ctx} from "../LoopApp";
import {Sheet} from "./Sheet";
import {Icon, type IconName} from "./icons";
import {startTeach, useTeach} from "./Teach";
import {select} from "../pages/chatStore";
import {purpose} from "../brief";
import {Avatar} from "./Platform";

const choices: [string,IconName][]=[
  ["xhs.warmup","spark"],["xhs.reply_comments","chat"],["xhs.read_stats","database"],["xhs.morning_check","today"],
];

export function QuickSheet({ctx,close,teach}:{ctx:Ctx;close:()=>void;teach:boolean}){
  const recording=useTeach();
  if(teach) return <Sheet icon="●" title="示范给它看" width={500} onClose={close} sub="选择一部本地手机，开始记录你在投屏中的操作">
    {recording.phoneId?<button className="btn" onClick={()=>{close();ctx.pip(recording.phoneId!)}}>继续当前示范</button>:<>
      {ctx.phones.filter(p=>!p.cloud).map(p=><button key={p.id} className="plain day-event" onClick={()=>{close();void startTeach(ctx,p.id)}}>
        <Icon name="phone"/><span>{p.name}<small>{p.model}</small></span><b>开始示范</b>
      </button>)}
      {!ctx.phones.some(p=>!p.cloud)&&<button className="btn" onClick={ctx.addPhone}>连接本地手机</button>}
    </>}
  </Sheet>
  return <Sheet icon="＋" title="交代一件事" sub="选择小红书账号的动作，和 Loop 聊清楚安排，确认后才执行。" width={620} onClose={close}>
    <div className="intent-list">{choices.map(([id,icon])=>
      <button key={id} onClick={()=>{
        close();
        const source=document.querySelector<HTMLElement>("[data-active-account]")?.dataset.activeAccount;
        const accountId=ctx.today?.accounts.find(a=>a.id===source&&a.platform==="xhs"&&!["bad","paused"].includes(a.status))?.id;
        ctx.openChat({key:"guided:"+id+":"+crypto.randomUUID(),accountId,title:skillTitle(id),evidence:purpose(id)});
      }}><Icon name={icon} size={22}/><b>{skillTitle(id)}</b><small>{purpose(id)}</small></button>)}</div>
  </Sheet>
}

export function Guided({ctx,id,project,refresh,initial}:{initial?:string;ctx:Ctx;id:string;project:string|null;refresh:()=>void}){
  const [skill,set]=useState<SkillCard>();
  const [error,fail]=useState("");
  const [account,pick]=useState(initial??"");
  const [busy,wait]=useState(false);
  const [detail,edit]=useState("");
  const [hour,time]=useState("09:00");
  useEffect(()=>{
    let live=true;
    loop.skills("").then(skills=>{
      if(!live)return;
      const found=skills.find(x=>x.id===id);
      if(!found)fail("当前版本没有这个流程，请检查技能安装。");
      else set(found);
    }).catch(e=>{if(live)fail(String(e))});
    return ()=>{live=false};
  },[id]);
  const list=ctx.today?.accounts.filter(a=>a.platform==="xhs")??[];
  const selected=list.find(a=>a.id===account&&!["bad","paused"].includes(a.status));
  async function propose(schedule:string) {
    if(!selected || busy || !skill)return;
    if(id!=="xhs.warmup" && detail && (!Number.isInteger(+detail) || +detail<1 || +detail>50)){
      fail("请选择 1 至 50 条");return;
    }
    wait(true);fail("");
    try{
      const thread=await loop.guidedPlan(selected.id,id,schedule,project,detail.trim());
      refresh();select(thread);
    }catch(e){fail(String(e));wait(false)}
  }
  return <div className="guided">
    <small>小红书　 /　 {skillTitle(id)}</small>
    <h2>想让我为哪个账号{skillTitle(id)}？</h2>
    <p>{skill?.about || purpose(id)}</p>
    <div className="op-actions">{list.map(a=><button key={a.id} className={"btn "+(account===a.id?"pri":"")} disabled={busy || ["bad","paused"].includes(a.status)}
      onClick={()=>pick(a.id)}><Avatar a={a} size={22}/>{a.handle}{["bad","paused"].includes(a.status)&&" · 需检查"}</button>)}
      <button className="btn gh" onClick={()=>ctx.addAccount()}><Icon name="plus" size={14}/> 添加账号</button>
    </div>
    {selected && skill && <>
      {id==="xhs.warmup"?<label>想看哪些话题？<input type="text" placeholder="例如，早餐、低糖食谱" value={detail} onChange={e=>edit(e.target.value)}/></label>:
        id!=="xhs.morning_check" && <label>{id==="xhs.reply_comments"?"每次最多处理几条评论？":"每次读几篇笔记？"}
          <input type="number" min="1" max="50" value={detail} placeholder="选填" onChange={e=>edit(e.target.value)}/></label>}
      <h3>{selected.handle} · 希望我什么时候做？</h3>
      <div className="op-actions">
        {Array.from(new Set(["manual",skill.schedule,"every 2h"].filter(Boolean))).map(s=>
          <button key={s} className="btn" disabled={busy} onClick={()=>propose(s)}>{s==="manual"?"仅这一次":schedText(s)}</button>)}
      </div>
      <div className="op-actions"><label>每天 <input type="time" value={hour} onChange={e=>time(e.target.value)}/></label>
        <button className="btn" disabled={!hour||busy} onClick={()=>propose("at "+hour)}>按这个时间拟计划</button></div>
      <small>按手机当地时间安排。选好后我会列出执行计划，供你核对。</small>
    </>}
    {error && <p className="down">{error}</p>}
  </div>
}
