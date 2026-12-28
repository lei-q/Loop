import {useState} from "react";
import type {Contact,Customer} from "./data";
import {Avatar,Evidence,Tag} from "./common";
import {direction,type Preferences} from "./Direction";
import {insightsOf,type Capture} from "./live";

export function localDate(offset=0){
 const d=new Date();
 d.setDate(d.getDate()+offset);
 return [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
}
export function followLabel(date?:string){
 if(!date)return "未安排";
 const prefix=date<localDate()?"已逾期 · ":date===localDate()?"今天 · ":date===localDate(1)?"明天 · ":"";
 return prefix+date;
}

export function LiveProfile({c,prefs,rows,onChange,show,analyze}:{
 c:Contact;prefs:Preferences;rows:Capture[];onChange:(patch:Partial<Preferences>)=>void;
 show:(ids:string[])=>void;analyze:()=>Promise<void>;
}){
 const [busy,setBusy]=useState(false),[error,report]=useState("");
 const current=rows[rows.length-1],insights=insightsOf(current);
 const goal=direction(prefs,0);
 const sections=[
  ["进展","上次聊到哪了","暂时没有可读的文字"],
  ["信息","对方提到的关键信息","暂未提取到明确的个人信息或偏好"],
  ["倾向","沟通倾向","样本不足，还看不出稳定的表达习惯"],
  ["预测","可能的回应","现有消息不足以判断对方下一步"],
  ["建议","接下来怎么聊","先了解对方的想法"]
 ];
 return <div className="live-profile">
  <div className="who"><Avatar p={c} size={40}/><div><h2>{c.name}</h2><div className="sub">{c.org} · {c.tie} · {c.since}</div></div></div>
  <div className="tags"><Tag tag={c.status}/><Tag tag={["bl",goal.stage]}/>{goal.goal&&<span>目标 · {goal.goal}</span>}</div>
  <div className="schedule">
    <div className="line"><b>跟进日期</b><strong>{followLabel(prefs.followUp)}</strong></div>
    <input aria-label="跟进日期" type="date" value={prefs.followUp??""} onChange={e=>onChange({followUp:e.target.value||undefined})}/>
    {[0,1,3,7].map((n,i)=><button key={n} className="btn sm" onClick={()=>onChange({followUp:localDate(n)})}>{["今天","明天","3 天后","一周后"][i]}</button>)}
    {prefs.followUp&&<button className="btn gh sm" onClick={()=>onChange({followUp:undefined})}>清除日期</button>}
    <p>自动保存在本机，可在「跟进日程」查看。</p>
  </div>
  <label className="memory">我的笔记
    <textarea rows={2} maxLength={1600} value={prefs.note??""} placeholder="记下约定、偏好或下次想聊的事，仅保存在本机" onChange={e=>onChange({note:e.target.value})}/>
  </label>
  <div className="line">
   <span>{current.profile?.length?"已结合模型分析":"本机整理"} · {c.msgs.length} 条消息</span>
   <button className="btn sm" disabled={busy||!c.msgs.length} onClick={async()=>{
     setBusy(true);report("");
     try{await analyze()}catch(e){report(String(e))}finally{setBusy(false)}
   }}>{busy?"正在分析…":current.profile?.length?"重新分析":"用模型分析"}</button>
  </div>
  {error&&<p role="alert" className="note rd">{error}</p>}
  <p className="muted">倾向和预测仅供参考，点击判断可核对原话。</p>
  {sections.map(([kind,title,empty])=>{
    const items=insights.filter(x=>x.kind===kind);
    return <section key={kind}>
     <h3>{title}</h3>
     {items.length?items.map((x,i)=><div key={i} className="finding"><Evidence show={show} value={[x.text,x.evidence.map(n=>"line-"+(n-1))]}/></div>):<p className="muted">{empty}</p>}
    </section>
  })}
  {!!c.msgs.length&&<div className="line"><button className="btn gh sm" onClick={()=>show(c.msgs.map(m=>m.id))}>查看全部原文</button>
    <button className="btn gh sm" onClick={()=>show([c.msgs[c.msgs.length-1].id])}>查看最近一条原文</button></div>}
  {rows.length>1&&<><h3>历次记录</h3>{rows.slice(0,-1).reverse().map(row=><details key={row.at}>
   <summary>{new Date(row.at).toLocaleDateString()} · {insightsOf(row).find(x=>x.kind==="进展")?.text??"暂无文字"}</summary>
   <div className="transcript">{(row.context??row.screen.lines).map((l,i)=><p key={i}>{l.side==="me"?"我":l.side==="other"?"对方":"来源不明"} · {l.text}</p>)}</div>
  </details>)}</>}
 </div>
}

export function People({book,rows,preferences,selected,select,profile,open}:{
 book:Record<string,Contact>;rows:Customer[];preferences:Record<string,Preferences>;
 selected:string;select:(id:string)=>void;profile:(id:string)=>void;open:(id:string)=>void;
}){
 const id=book[selected]?selected:rows[0]?.id,c=book[id],prefs=preferences[id]??{};
 if(!c)return <div className="empty">打开手机聊天后，联系人会显示在这里。</div>;
 return <div className="people">
  <div className="scroll">{rows.map(m=><button className="mrow" key={m.id} aria-pressed={m.id===id} onClick={()=>select(m.id)}>
    <Avatar p={m}/><div><div className="nm">{m.name} · {m.org}</div><div className="sb">{m.note}</div></div>
    <Tag tag={preferences[m.id]?.followUp?["bl",followLabel(preferences[m.id].followUp)]:book[m.id].status}/>
  </button>)}</div>
  <div className="sel scroll"><Avatar p={c} size={40}/><h3>{c.name} · {c.org} · {c.tie}</h3>
    <p>{direction(prefs,0).stage} · 跟进 {followLabel(prefs.followUp)}</p>
    {prefs.goals&&<p>{direction(prefs,0).goal}</p>}
    <div className="sec">上次聊到</div><p>{c.intent.t}</p>
    <div className="sec">下一步</div><p>{c.reminder?.[0]}</p>
    {prefs.note&&<><div className="sec">我的笔记</div><p>{prefs.note}</p></>}
    <button className="btn pri sm" onClick={()=>open(id)}>去会话</button> <button className="btn sm" onClick={()=>profile(id)}>看档案</button>
  </div>
 </div>
}
