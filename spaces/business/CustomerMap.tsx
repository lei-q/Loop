import {useState,useEffect} from "react";
import {STAGES,type Customer,type Contact} from "./data";
import {trend,Avatar,Tag} from "./common";

export function CustomerMap({rows,selected,select,book,waiting,open,profile,prepare}:{
 rows:Customer[];selected:string;select:(id:string)=>void;book:Record<string,Contact>;waiting:string[];
 open:(id:string)=>void;profile:(id:string)=>void;prepare:(m:Customer)=>void
}){
 const [t,setT]=useState(1), [run,start]=useState(0);
 useEffect(()=>{
   if(!run)return;
   const now=performance.now();
   let frame:number;
   function step(time:number){const f=Math.max(0,Math.min(1,(time-now)/1800));setT(1-(1-f)**3);if(f<1)frame=requestAnimationFrame(step)}
   frame=requestAnimationFrame(step);
   return ()=>cancelAnimationFrame(frame);
 },[run]);
 const sel=rows.find(m=>m.id===selected)??rows[0];
 if(!sel)return <div className="empty">在「会话」中读取手机上的聊天后，这里会显示客户。</div>;
 const live=!!book[sel.id]?.screen;
 const source=(m:Customer)=>live?book[m.id].tie+" · "+m.org:m.org;
 const hasWeek=rows.some(m=>m.tw!=null);
 const cw=830/8;
 const xy=(m:Customer,t:number)=>{
   const group=rows.filter(v=>v.stage===m.stage);
   const off=(group.indexOf(m)-(group.length-1)/2)*Math.min(46,92/group.length);
   const st=m.ws==null?m.stage:m.ws+(m.stage-m.ws)*t;
   const temp=m.tw==null?m.temp:m.tw+(m.temp-m.tw)*t;
   return {x:50+(st+.5)*cw+off,y:24+(100-temp)*530/70};
 };
 const radius=(m:Customer)=>9+Math.sqrt(m.val)*6;
 const diff=(m:Customer)=>m.temp-(m.tw??m.temp);
 const amount=(m:Customer)=>m.val?"¥"+m.val+" 万":"";
 const cold=rows.filter(m=>diff(m)<=-10).sort((a,b)=>b.val-a.val);
 const hot=rows.filter(m=>diff(m)>=8).sort((a,b)=>diff(b)-diff(a));
 function row(m:Customer){return <button className="mrow" key={m.id} aria-pressed={sel.id===m.id} onClick={()=>select(m.id)}><Avatar p={m} size={28}/><div style={{minWidth:0}}><div className="nm">{m.name} <span className="lbl">{live?source(m):amount(m)}</span></div><div className="sb">{STAGES[m.stage]} · {m.note}</div></div><Tag tag={waiting.includes(m.id)?["or","待回复"]:trend(m.tw==null?null:diff(m))}/></button>}
 return <div className="pane map-pane on"><div className="mapw"><div className="mt"><span className="lbl">{live?"优先显示已设阶段，温度按已读文字估计"+(hasWeek?" · 虚线是一周前":" · 暂无一周前的数据"):"越往右越接近成交 · 越往上越热 · 圆越大单子越大 · 虚线是一周前"}</span>{hasWeek&&<button className="btn sm" style={{marginLeft:"auto"}} onClick={()=>start(run+1)}>▶ 回放这一周</button>}</div>
 <svg className="map-svg" viewBox="0 0 900 600">
 {STAGES.map((s,i)=><g key={i}><rect x={50+i*cw} y={24} width={cw} height={530} fill={i%2?"transparent":"var(--panel)"}/><text x={50+(i+.5)*cw} y={576} textAnchor="middle" fontSize={12} fill="var(--fg3)">{s}</text></g>)}
 <path d="M50 327H880" stroke="var(--line2)" strokeDasharray="3 4"/><g fontSize={11} fill="var(--fg3)" textAnchor="end"><text x="38" y="34">热</text><text x="38" y="550">冷</text><text x="874" y="321">温度 60</text></g>
 {rows.map(m=>{const a=xy(m,0),b=xy(m,1);return m.tw!=null&&<g key={m.id} stroke="var(--fg4)" strokeDasharray="2 3" fill="none"><line x1={a.x} y1={a.y} x2={b.x} y2={b.y}/><circle cx={a.x} cy={a.y} r={radius(m)}/></g>})}
 {[...rows].sort((a,b)=>b.val-a.val).map(m=>{
  const p=xy(m,t),r=radius(m),fill=diff(m)<=-10?"var(--amber)":diff(m)>=8?"var(--mint)":"var(--fg3)";
  return <g key={m.id} className="bub" role="button" aria-label={m.name} tabIndex={0} onKeyDown={e=>{if(e.key==="Enter")select(m.id)}} onClick={()=>select(m.id)} transform={"translate("+p.x+","+p.y+")"}>
  {waiting.includes(m.id)&&<circle r={r+5} fill="none" stroke="var(--orange)" strokeWidth={2}><animate attributeName="r" values={[r+3,r+8,r+3].join(";")} dur="1.6s" repeatCount="indefinite"/><animate attributeName="opacity" values="1;.3;1" dur="1.6s" repeatCount="indefinite"/></circle>}
  <circle className="c" r={r} fill={"color-mix(in srgb,"+fill+" 24%,var(--bg))"} stroke={sel===m?"var(--fg)":fill} strokeWidth={sel===m?2:1.3}/>
  <text y={r+14} textAnchor="middle" fontSize={11.5} fill="var(--fg)">{m.name.slice(0,10)}</text><text y="4" textAnchor="middle" fontSize="10" fill="var(--fg2)">{m.val||""}</text></g>
 })}
 </svg>
 <div className="legend"><span><i style={{background:"var(--orange)"}}/>等你回</span><span><i style={{background:"var(--amber)"}}/>一周降了 10 度以上</span><span><i style={{background:"var(--mint)"}}/>在升温</span></div></div>
 <div className="mside"><div className="sel"><Avatar p={sel} size={36}/><h3>{sel.name} <span className="lbl">{source(sel)}</span></h3><p>{sel.note}</p><div className="sec">{[STAGES[sel.stage],amount(sel),trend(sel.tw==null?null:diff(sel))[1]].filter(Boolean).join(" · ")}</div>
 {book[sel.id]?<><button className="btn pri sm" onClick={()=>open(sel.id)}>去会话</button> <button className="btn sm" onClick={()=>profile(sel.id)}>看档案</button></>:<button className="btn sm" onClick={()=>prepare(sel)}>备一条跟进</button>}</div>
 {(!live||!!cold.length)&&<><div className="sec">{live?"正在降温":"冷掉的大单"} · {cold.length}{!live&&<span className="r">¥{cold.reduce((sum,m)=>sum+m.val,0).toFixed(1)} 万</span>}</div>{cold.map(row)}</>}
 {(!live||!!hot.length)&&<><div className="sec">正在升温</div>{hot.map(row)}</>}
 {live&&cold.length+hot.length<rows.length&&<><div className="sec">{cold.length+hot.length?"其他客户":"全部客户"}</div>{rows.filter(m=>!cold.includes(m)&&!hot.includes(m)).map(row)}</>}
 </div></div>
}
