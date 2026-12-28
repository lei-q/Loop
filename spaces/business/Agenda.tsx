import {followLabel,localDate} from "./LiveProfile";
import {useState} from "react";
import {promises,reviews,STAGES,TIES,type Contact,type Customer} from "./data";
import {Avatar,Tag,trend,type Sent} from "./common";

export function Agenda({book,rows,waiting,sent,open,discuss,map,review,preview,draft,dates,profile,weekly}:{
 book:Record<string,Contact>;rows:Customer[];waiting:string[];sent:Sent;
 draft:(id:string)=>string;dates:Record<string,string|undefined>;profile:(id:string)=>void;weekly:number;
 open:(id:string)=>void;discuss:(id:string)=>void;map:(id:string)=>void;review:()=>void;preview:boolean
}){
 const [snoozes,set]=useState<Record<string,string>>({});
 const delta=(m:Customer)=>m.temp-(m.tw??m.temp);
 const today=localDate();
 const scheduled=rows.filter(m=>dates[m.id]).sort((a,b)=>dates[a.id]!.localeCompare(dates[b.id]!));
 const due=preview?promises.filter(p=>p.w==="me"&&(p.st==="over"||p.st==="soon")&&(p.c!=="li"||!sent.li?.x.includes("实物图"))):[];
 return <div className="agenda">
 <div className="disp">{preview?"早上好，王总。":""}{waiting.length?<b>{waiting.length} 个人在等你回</b>:"没有待回复会话"}{preview&&"。鼎盛和锦程两单在变冷"}{due.some(p=>p.st==="over")&&<>，你答应李经理的样品<span className="o">逾期 1 天</span></>}</div>
 <div className="tgrid"><div className="scroll">
 {!preview&&<>
   <div className="sec">已安排跟进 · {scheduled.length}</div>
   {!scheduled.length&&<p className="play">还没有跟进安排。选择右侧联系人设置日期。</p>}
   {scheduled.map(m=>{
     const date=dates[m.id]!;
     return <div key={m.id} className={"need"+(date<today?" must":"")}>
       <Avatar p={m} size={40}/><div><div className="src">{book[m.id].tie} · {m.org}</div>
       <h3>{m.name} <Tag tag={[date<=today?"or":"bl",followLabel(date)]}/></h3>
       <div className="q">{m.note}</div><div className="acts">
       <button className="btn pri sm" onClick={()=>open(m.id)}>去跟进</button>
       <button className="btn gh sm" onClick={()=>profile(m.id)}>调整日期</button></div></div>
     </div>
   })}
 </>}
 {!!waiting.length&&<div className="sec">需要你回 · {waiting.length}<span className="r">{preview?"按 价值 × 紧急 排序":"最近读取的会话"}</span></div>}
 {waiting.map(id=>{const c=book[id],t=TIES[c.tie as keyof typeof TIES];return <div key={id} className="need"><Avatar p={c} size={40} tie={preview}/><div style={{flex:1}}>
 <div className="src">{preview?"手机 "+t.ph+" · "+t.n+" · "+c.wait+"前":c.tie+" · "+c.org}</div><h3>{c.name} · {c.org} <Tag tag={c.status}/></h3>
 <div className="q">{c.last}</div>{!preview&&draft(id)?<div className="pre"><span className="k">当前草稿</span>{draft(id)}</div>:
 (preview||c.noDraft)&&<div className="pre"><span className="k">{c.noDraft?"这条我只给要点，措辞你来定":"Loop 备好了一条"}</span>{c.noDraft?.pts.slice(0,2).join("；")??c.drafts?.[0].x}</div>}
 <div className="acts"><button className="btn pri sm" onClick={()=>open(id)}>去回复</button><button className="btn gh sm" onClick={()=>discuss(id)}>聊聊再定</button></div></div></div>})}
 {(due.length>0||Object.values(sent).some(s=>s.prom))&&<div className="sec">你答应的，快到期了</div>}
 {due.map((p,idx)=>{const c=book[p.c]??rows.find(m=>m.id===p.c)!;return <div key={p.c+"-"+idx} className={"need"+(p.st==="over"?" must":"")}><Avatar p={c} size={40}/><div><div className="src">你答应{c.name} · {p.due}</div><h3>{p.t} <Tag tag={[p.st==="over"?"or":"am",p.lab]}/></h3><div className="q">「{p.qx}」</div>
 <div className="acts">{p.st==="over"?<button className="btn or sm" onClick={()=>open(p.c)}>去补上</button>:<button className="btn sm" onClick={()=>set({...snoozes,[p.c]:"到期前一天 09:00 提醒你"})}>提醒我</button>}<button className="btn gh sm" onClick={()=>set({...snoozes,[p.c]:"明天 09:00 提醒你"})}>明天再说</button>{snoozes[p.c]}</div></div></div>})}
 {Object.entries(sent).map(([id,s])=>s.prom&&<div className="need" key={id}>{book[id].name} · {s.prom}<Tag tag={["mi","新记下"]}/></div>)}
 <div className="sec">每周复盘</div><div className="need"><div><h3>{preview?"这周推进 5 单、成交 1 单":"近 7 天读取了 "+weekly+" 个会话"}</h3><button className="btn pri sm" onClick={review}>看复盘</button></div></div>
 </div><div className="pnl scroll" style={{padding:16}}><div className="line"><h3>{preview?"这周冷热":"跟进日期"}</h3><button className="btn gh sm" onClick={()=>map("")}>看全部联系人 →</button></div>
 {!preview?rows.map(m=><button className="mrow" key={m.id} onClick={()=>profile(m.id)}>
  <Avatar p={m} size={28}/><div><div className="nm">{m.name} · {m.org}</div><div className="sb">{m.note}</div></div>
  <Tag tag={["bl",dates[m.id]?followLabel(dates[m.id]):"安排日期"]}/></button>):rows.filter(m=>m.tw!=null).sort((a,b)=>delta(a)-delta(b)).map(m=><button className="trow" key={m.id} onClick={()=>map(m.id)}><Avatar p={m} size={28}/><div><div className="nm">{m.name} <span className="lbl">{m.org}</span></div><div className="sb">{STAGES[m.stage]} · {m.note}</div></div><Tag tag={trend(m.tw==null?null:delta(m))}/><div className="v">{m.val?"¥"+m.val+" 万":""}</div></button>)}</div>
 </div></div>
}

export function Review({preview,rows,quote}:{preview:boolean;rows:Customer[];quote:(key:string)=>void}){
 const [trial,set]=useState<string[]>([]);
 const funnel=preview?[18,14,11,9,3,3]:STAGES.map((_,i)=>rows.filter(m=>m.stage>=i).length);
 return <>
 {preview&&<><h2>这周推进了 5 单、成交 1 单</h2><div className="kpis">{[["新线索","4"],["推进","5"],["成交","1","¥6 万"],["丢了","1","马经理"],["承诺兑现","7/9"],["平均回复","3.2","小时"]].map(([k,n,d])=><div className="pnl kpi" key={k}><div className="k">{k}</div><div className="n">{n}<small>{d}</small></div></div>)}</div></>}
 <div className="rgrid"><div>{preview?<><div className="sec">关于你 · 你自己可能没注意到的</div>
 {reviews.map(b=><div key={b.t} className="pnl blind"><div className="hd2"><h3>{b.t}</h3><Tag tag={b.tag}/></div><div className="num">{b.num}</div>
 {b.q.map(([label,t,id])=><button className="quote" key={id} onClick={()=>quote(id)}><span className="w">{label}</span>{t}</button>)}
 <div className="trial"><span className="probe">下周小试验</span>{b.trial}<button className="btn sm" disabled={trial.includes(b.t)} onClick={()=>set([...trial,b.t])}>{trial.includes(b.t)?"已排进下周":"下周试试"}</button></div></div>)}
 <div className="pnl blind">上周的试验 · 保留<div className="num">晚上 9 点后不回消息，第二天的回复率没变，你少熬了 4 个晚上。</div></div></>:<>
 <h3>近 7 天已读取的会话 · {rows.length}</h3>{rows.map(m=><button className="quote" key={m.id} onClick={()=>quote(m.id)}>{m.name} · {m.note}</button>)}</>}</div>
 {preview&&<div><div className="pnl blind"><h3>卡在哪一步</h3><div className="lbl">{preview?"过去 60 天，每一步还剩多少单":"按已读取的文字估计所到阶段"}</div>
 {funnel.map((v,i)=><div className={"fun"+(preview&&i===4?" stuck":"")} key={i}>{STAGES[i]}<div className="bar"><i style={{width:v/Math.max(1,funnel[0])*100+"%"}}/></div><span className="c">{v}</span></div>)}
 {preview&&<div className="play">报价 → 谈判只剩 33%，卡在报价之后。</div>}</div>
 {preview&&<div className="pnl blind"><h3>丢单复盘 · 马经理</h3><div className="lbl">宏图教育 · ¥2.8 万 · 丢在「需求」</div><ol className="pts"><li>3 次回复间隔超过 8 小时，最长 19 小时</li><li>11/25 他说「另一家已经出方案了」，你第二天才回</li><li>你一直在问需求，没有先给一个方案草图</li></ol></div>}</div>}</div></>
}
