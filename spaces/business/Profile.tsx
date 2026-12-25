import {useState,useEffect} from "react";
import {STAGES,DAYS,WK,type Contact} from "./data";
import {Avatar,Evidence,Tag} from "./common";

export function Profile({c,show,count,followUp,schedule}:{c:Contact;show:(ids:string[])=>void;count:number;followUp?:string;schedule:(date:string)=>void}){
 const [day,setDay]=useState(8),[play,replay]=useState(false);
 const first=Math.max(0,c.temp.findIndex(v=>v!=null));
 const date=(i:number)=>{
   if(!c.screen)return DAYS[i]+" "+WK[i];
   const d=new Date();d.setDate(d.getDate()+i-8);
   return (d.getMonth()+1)+"/"+d.getDate();
 };
 useEffect(()=>{
   if(!play)return;
   if(day===8){replay(false);return}
   const id=setTimeout(()=>setDay(day+1),650);
   return ()=>clearTimeout(id);
 },[day,play]);
 const port=c.ports.filter(p=>p.d<=day).pop();
 const ev=(s:string,ids:string[])=><Evidence value={[s,ids]} show={show}/>;
 const x=(i:number)=>6+36*i,y=(v:number)=>10+(100-Math.max(20,v));
 const path=(a:(number|null)[])=>a.flatMap((v,i)=>v==null?[]:[x(i)+","+y(v)]).join(" ");
 const event=c.events.filter(([i])=>i<=day).pop();
 return <>
 <div className="who"><Avatar p={c} size={46} tie={!c.screen}/><div><h2>{c.name}</h2><div className="sub">{c.screen?"会话标题 · "+c.org:c.full+" · "+c.org+" · "+c.role}</div><div className="sub">{c.screen?c.tie:"工作号 "+c.tie} · {c.since}</div></div></div>
 {c.screen&&<div className="schedule">
   <label>跟进日期<input type="date" value={followUp??""} onChange={e=>schedule(e.target.value)}/></label>
   {followUp&&<button className="btn gh sm" onClick={()=>schedule("")}>清除日期</button>}
   <p>保存在本机，显示在「跟进日程」中。</p>
 </div>}
 <div className="tags"><Tag tag={c.stage==null?["gr",c.kind]:["bl",STAGES[c.stage]]}/>{c.type&&<Tag tag={["vi",c.type]}/>}<Tag tag={["gr",c.value]}/>{!c.screen&&<Tag tag={c.status}/>}</div>
 <div className="port">{port?.s.map((s,i)=>typeof s==="string"?s:<span key={i} className={day<8&&port.d===day?"nw":""}>{ev(...s)}</span>)??"当天还没有会话记录"}</div>
 <div className="now">{day===8?<><div className="k"><span className="pd or"/>{c.screen?"最近一次读取":"此刻他在想"}</div><div className="t">{ev(c.intent.t,c.intent.ev)}</div>{!c.screen&&<div className="cf">把握<div className="bar"><i style={{width:c.intent.c*100+"%"}}/></div>{Math.round(c.intent.c*100)}%</div>}</>:<><div className="k">回到 {date(day)}</div><div className="t">那时你对他的了解就这么多。拖回今天，看此刻他在想什么。</div><div className="cf">意向温度 {c.temp[day]??"—"} · 信任 {c.trust[day]??"—"}</div></>}</div>
 {!!c.care.length&&<div className="sec">他在意<span className="r">{c.screen?"按提及次数":"越长越在意"}</span></div>}
 {c.care.map(([k,v,ids])=><div key={k} className="care"><span>{ev(k,ids)}</span><div className="bar"><i style={{width:v*100+"%"}}/></div><span className="c">{ids.length} 条</span></div>)}
 {!!c.mines.length&&<div className="sec">别踩</div>}{c.mines.map(([k,t,ids])=><div key={k} className="mine">{k} · {ev(t,ids)}</div>)}
 <div className="sec">对他的打法</div><div className="play">{c.play}{c.rel&&<div><Tag tag={["am",c.rel[0]]}/> {ev(c.rel[1],c.rel[2])}</div>}</div>
 {!!c.gaps.length&&<div className="sec">还没摸清的<span className="r">问到了会自动补上</span></div>}
 {c.gaps.map(g=><div key={g.q} className="gap"><div className="q">{g.q}<span className={"st "+(g.imp==="高"?"am":"gr")}>影响{g.imp}</span></div><div className="p">→ {g.p}</div></div>)}
 {!!c.facts.length&&<div className="sec">关键信息</div>}
 {c.facts.map(([k,t,ids,conflict])=><div key={k} className={"fact"+(conflict?" cf":"")}><span className="k">{k}</span><span className="v">{ev(t,ids)} {conflict&&<Tag tag={["am","前后不一致"]}/>}</span></div>)}
 {c.orgMap&&<><div className="sec">鼎盛科技里的人</div><div className="org"><div className="n un">陈总 · 拍板 · 你没接触过</div><div className="ln"/><div className="row2"><div className="n me2"><Avatar p={c} size={22}/>李经理 · 采购 · 在聊</div><div className="n un">财务 · 还不知道是谁</div></div></div></>}
 <div className="sec">来自 {count} 条{c.screen?"已读取的消息":"消息"} · 需要时点证据查看原文</div>
 <div className="trend pnl" style={{padding:12}}><div className="line"><h3>关系走势</h3><button className="btn gh sm" disabled={first===8} onClick={()=>{setDay(first);replay(true)}}>▶ 回放</button></div>
 <svg viewBox="0 0 300 112" height="112"><path d="M6 60H294" stroke="var(--line2)" strokeDasharray="2 3"/>
 <polyline points={path(c.trust)} stroke="var(--blue)" strokeDasharray="3 3" fill="none" strokeWidth="1.4"/><polyline points={path(c.temp)} stroke="var(--fg)" fill="none" strokeWidth="1.8"/>
 {c.events.map(([i,n])=>c.temp[i]!=null&&<circle key={i} cx={x(i)} cy={y(c.temp[i])} r="3.2" fill="var(--panel)" stroke="var(--fg2)"><title>{date(i)} {n}</title></circle>)}
 <line x1={x(day)} x2={x(day)} y1={6} y2={92} stroke="var(--fg3)"/>
 {[0,4,8].map(i=><text key={i} x={x(i)} y={106} fontSize={10} fill="var(--fg3)" textAnchor={i===0?"start":i===8?"end":"middle"}>{i===8?"今天":date(i).split(" ")[0]}</text>)}</svg>
 <div className="legend"><span><i style={{background:"var(--fg)"}}/>意向温度{c.screen?"（估计）":""}</span>{!c.screen&&<span><i style={{background:"var(--blue)"}}/>信任</span>}<span>{event&&date(event[0])+" "+event[1]}</span></div>
 <div className="scrub"><input type="range" aria-label="档案日期" min={first} max={8} disabled={first===8} value={day} onChange={e=>{replay(false);setDay(+e.target.value)}}/><span className="d">{day===8?"今天":date(day)}</span></div></div></>
}
