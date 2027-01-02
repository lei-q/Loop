import {useState,useEffect} from "react";
import {coverage,dimension,dimensions,historyOf,suggestion,type Evolution,type Fact} from "../evolution";
import {type AccountDetail, loop} from "../api";
import type {Ctx} from "../LoopApp";
import {when} from "../operations";
import {platformName} from "./Platform";
import {select} from "../pages/chatStore";
import "./evolution.css";
import { UserError } from "./developerMode";

export function useHistory(id:string,detail:AccountDetail){
  const [data,set]=useState<Evolution>();
  const [error,fail]=useState("");
  const [version,tick]=useState(0);
  useEffect(()=>{
    let active=true;
    historyOf(id).then(x=>{if(active){set(x);fail("")}}).catch(e=>{if(active)fail(String(e))});
    return ()=>{active=false};
  },[id,detail,version]);
  return {data,error,refresh:()=>tick(i=>i+1)};
}

function xy(angle:number,r:number){
  return [220+Math.sin(angle)*r,220-Math.cos(angle)*r] as const;
}
const sources:Record<string,string>={you:"你确认的",loop:"Loop 整理",data:"运营数据"};
const hue=(f:Fact)=>f.finalText?"var(--blue)":f.source==="you"?"var(--fg)":f.source==="data"?"var(--mint)":"var(--violet)";

export function Portrait({d,ctx,reload}:{d:AccountDetail;ctx:Ctx;reload:()=>void}){
  const a=d.account!;
  const {data,error,refresh}=useHistory(a.id,d);
  const [index,seek]=useState<number|null>(null);
  const [playing,play]=useState(false);
  const [dim,pick]=useState<number|null>(null);
  const [pin,point]=useState("");
  const [busy,wait]=useState(false);
  const all=(data?.facts??[]).filter(f=>f.account===a.id).sort((x,y)=>x.at-y.at);
  const n=Math.min(index??all.length,all.length);
  const facts=all.slice(0,n);
  const groups=dimensions.map((_,i)=>facts.filter(f=>dimension(f)===i));
  const current=dim??Math.max(0,groups.findIndex(g=>g.length>0));
  const name=dimensions[current];
  const idea=suggestion(facts);
  const item=facts.find(f=>f.id===pin);
  const history=groups[current].slice().reverse();
  const now=n===all.length;
  useEffect(()=>{
    if(!playing)return;
    if(now){play(false);seek(null);return}
    const t=setTimeout(()=>seek(n+1),Math.max(100,Math.min(700,8000/all.length)));
    return ()=>clearTimeout(t);
  },[n,playing,now,all.length]);
  const change=(i:number,id="")=>{pick(i);point(id)};
  async function remember(text:string){
    if(busy || !text.trim())return;
    wait(true);
    try{
      await loop.addMemory(a.id,"rule",text);
      refresh();reload();ctx.refresh();
      ctx.toast("已记入 "+a.handle+" 的回复规则");
    }catch(e){ctx.toast(String(e),true)}finally{wait(false)}
  }
  if(error)return <p className="down"><UserError error={error} /> <button className="btn sm" onClick={refresh}>重试</button></p>;
  if(!data)return <p>正在整理账号记忆…</p>;
  const seen=new Set<number>();
  const path=all.map((f,i)=>{seen.add(dimension(f));return [(i+1)/all.length*110,30-seen.size*3.5].join(",")});
  return <div className="portrait">
    <div className="op-heading"><div><h3>账号画像 · {a.handle}</h3>
      <small>本号 {n} 条依据 · {platformName(a.platform)}</small></div>
      <span className="sp"/>
      <svg width="114" height="34" aria-label="记忆维度覆盖率的变化"><polyline points={["0,30",...path].join(" ")} fill="none" stroke="var(--mint)" strokeWidth="1.6"/></svg>
      <div><small>画像清晰度</small><strong>{coverage(facts)}%</strong></div>
    </div>
    <div className="portrait-grid">
      <section className="card orbit">
        <svg viewBox="0 0 440 440" aria-label="八维人格年轮，选择维度或记忆查看来源">
          {[45,76,107,138,165].map(r=><circle key={r} cx="220" cy="220" r={r} fill="none" stroke="var(--line2)"/>)}
          {groups.map((g,i)=>{
            const angle=i*Math.PI/4;
            const [x,y]=xy(angle,193);
            const r=45+Math.min(111,Math.sqrt(g.length)*42);
            const arc=(len:number)=>"M "+xy(angle-.36,43).join(" ")+" L "+xy(angle-.36,len).join(" ")+" A "+len+" "+len+" 0 0 1 "+xy(angle+.36,len).join(" ")+" L "+xy(angle+.36,43).join(" ")+" Z";
            return <g key={i} role="button" tabIndex={0} aria-label={dimensions[i]+" "+g.length+" 条"} onClick={()=>change(i)} onKeyDown={e=>{if(e.key==="Enter")change(i)}}>
              <path d={arc(165)} fill={current===i?"var(--panel3)":"transparent"} stroke="var(--line)"/>
              {!!g.length && <path d={arc(r)} fill="var(--orange)" fillOpacity=".14" stroke="var(--orange)" strokeOpacity=".35"/>}
              <text x={x} y={y-2} textAnchor="middle" fill={current===i?"var(--orange)":"var(--fg)"}>{dimensions[i]}</text>
              <text x={x} y={y+14} textAnchor="middle" fill="var(--fg3)" fontSize={11}>{g.length} 条</text>
              {g.slice(-20).map((f,j)=>{
                const [cx,cy]=xy(angle+(j%3-1)*.12,60+Math.min(95,(f.at-all[0].at)/Math.max(1,all[all.length-1].at-all[0].at)*95));
                return <circle key={f.id} cx={cx} cy={cy} r={pin===f.id?7:4} fill={hue(f)} stroke="var(--panel)" onClick={e=>{e.stopPropagation();change(i,f.id)}}><title>{f.text}</title></circle>;
              })}
            </g>
          })}
          <circle cx="220" cy="220" r="37" fill="#eaaa79"/>
          <text x="220" y="228" textAnchor="middle" fontSize="23" fill="#442613">{a.handle.replace("@","").slice(0,1)}</text>
        </svg>
        <div className="op-actions">
          <button className="btn sm" disabled={!all.length} onClick={()=>{if(now)seek(0);play(!playing);point("")}}>{playing?"暂停":"回放"}</button>
          <input type="range" aria-label="回看记忆" min={0} max={all.length} value={n} onChange={e=>{play(false);seek(+e.target.value===all.length?null:+e.target.value);point("")}}/>
          <small>{now?"现在":n?when(facts[n-1].at):"初始"}</small>
        </div>
        <p className="dim">● 确认　<span className="up">● 数据</span>　<span style={{color:"var(--blue)"}}>● 修改</span>　<span style={{color:"var(--violet)"}}>● 整理</span></p>
        <small>清晰度按有依据的维度数 ÷ 8 计算。按现存记忆的更新时间回放，越靠外越新，每个维度显示最近 20 个点。</small>
      </section>
      <section className="portrait-notes">
        <h3>{name} · {history.length} 条依据</h3>
        {!!history.length && <div className="evidence">{(item?[item]:history).map(f=><div key={f.id}>
          <small>{when(f.at)} · {sources[f.source]||f.source} · {f.handle}</small>
          <p>{f.text}</p>
          {f.quote && f.quote!==f.text && <blockquote>{f.quote}</blockquote>}
          {f.draft && <div><small>原稿 · {f.draft}</small></div>}
          {f.finalText && <div><small>修改后 · {f.finalText}</small></div>}
          {f.dropReason && <div><small>未采用 · {f.dropReason}</small></div>}
          {f.run && <button className="plain" onClick={()=>ctx.trace(f.run!)}>查看操作</button>}
          {f.thread && <button className="plain" onClick={()=>{select(f.thread!);ctx.go({page:"chat"})}}>查看来源对话</button>}
        </div>)}{item && <button className="plain" onClick={()=>point("")}>全部依据</button>}</div>}
        {now && <>
          {idea && !facts.some(f=>f.text===idea.text) && <div className="insight"><b>最近的修改</b><p>{idea.n} 条改稿里，{idea.removed} 条去掉了感叹号。以后少用感叹号吗？</p>
            <button className="btn sm" disabled={busy} onClick={()=>remember(idea.text)}>记为偏好</button></div>}
        </>}
      </section>
    </div>
  </div>;
}
