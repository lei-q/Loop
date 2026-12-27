import {useEffect,useState} from "react";
import {assessments} from "./life";
import {compareReleases,clusters,example,remedy,totals,utcDay} from "./quality";
import {candidates} from "./diagnose";
import type {Report} from "./reports";
import type {Store} from "./domain";
type Nav=(tab:number,id?:number)=>void;
type Props={s:Store;demo:boolean;go:Nav; report?:Report; reload:()=>void};
const percent=(n:number,d:number)=>d?(100*n/d).toFixed(1)+"%":"—";
const dayLabel=(day:number)=>new Date(day*86400000).toISOString().slice(5,10);
const number=(n:number)=>n.toLocaleString("zh-CN");
export function useReports(demo:boolean) {
  const [state,set]=useState<Report>(), [rev,refresh]=useState(0);
  useEffect(()=>{
    if(demo){set(undefined);return}
    let active=true;
    async function load(){
      try {
        const res=await fetch("/api",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({space:"local",report:true})});
        if(!res.ok)throw Error();
        const data=await res.json();
        if(active)set(data);
      }catch{if(active)set({status:"offline",rows:[]})}
    }
    void load();
    const timer=setInterval(load,60000);
    return ()=>{active=false;clearInterval(timer)};
  },[demo,rev]);
  return {report:demo?{status:"demo" as const,rows:example()}:state,reload:()=>refresh(n=>n+1)};
}

export function Performance({s,go,report,reload,demo}:Props) {
  const [days,setDays]=useState(7), [version,setVersion]=useState("");
  const rows=report?.rows??[];
  const allVersions=[...new Set(rows.map(x=>x.version))].sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));
  const key=allVersions.includes(version)?version:"";
  const q=totals(rows,days,key);
  const covered=!!q.chat||!!q.requests||!!q.calls||!!(q.done+q.failed+q.stopped);
  const chartMax=Math.max(1,...q.series.map(x=>x.done+x.failed+x.stopped));
  const queue=clusters(s);
  const pending=candidates(s).filter(x=>!x.dismissed&&!x.blocked);
  const cards=[
    ["任务完成率",percent(q.done,q.done+q.failed+q.stopped),number(q.done)+" 完成 · "+q.failed+" 失败 · "+q.stopped+" 停止"],
    ["疑似纠正占比",percent(q.corrections,q.requests),q.corrections+" 条纠正信号 · "+q.repeat+" 条疑似重复"],
    ["工具无报错率",percent(q.calls-q.failures,q.calls),number(q.calls)+" 次调用 · "+q.failures+" 次报错"],
    ["平均对话耗时",q.chat?(q.ms/q.chat/1000).toFixed(2)+" s":"—",number(q.chat)+" 轮 · 估算 ¥"+(q.cents/100).toFixed(2)],
  ];
  return <>
    <div className="qualityFilters">
      <span className={"connection "+(report?.status==="connected"?"live":"")}>{!report?"正在读取":({
        demo:"模拟统计 · 不含真实用户",offline:"暂时无法连接汇总服务",unconfigured:"未配置体验数据接口",connected:"团队汇总 · 每分钟刷新",
      }[report.status])}</span>
      <div className="row">
        <select aria-label="客户端版本" value={key} onChange={e=>setVersion(e.target.value)}><option value="">全部版本</option>{allVersions.map(x=><option key={x}>{x}</option>)}</select>
        {[7,14,30].map(n=><button key={n} aria-pressed={days===n} onClick={()=>setDays(n)}>{n} 天</button>)}
        {!demo&&<button onClick={reload}>刷新</button>}
      </div>
    </div>
    <div className="tiles">{cards.map(([label,value,foot])=><article key={label}><span>{label}</span><b>{value}</b><small>{covered?foot:"等待统计"}</small></article>)}</div>
    <div className="qgrid">
      <article>
        <div className="qtitle"><h2>任务结果</h2><small>按 UTC 自然日 · 含停止</small></div>
        {covered?<><div className="chart">{q.series.map(x=>{
          const total=x.done+x.failed+x.stopped;
          const label=dayLabel(x.day)+"　完成 "+x.done+"，失败 "+x.failed+"，停止 "+x.stopped;
          return <div className="bar" role="img" aria-label={label} title={label} key={x.day}>
            <i style={{height:100*x.done/chartMax+"%"}}/><i style={{height:100*x.failed/chartMax+"%"}}/><i style={{height:100*x.stopped/chartMax+"%"}}/>
            {!total&&<i className="none"/>}
          </div>
        })}</div><div className="qtitle legend"><small>{dayLabel(utcDay()-days+1)}</small><span>完成</span><span>失败</span><span>停止</span><small>{dayLabel(utcDay())}</small></div></>:
          <div className="blankChart"><b>暂无该范围的统计</b><p>{report?.status==="unconfigured"?"配置接收服务后，这里会显示参与体验计划的客户端汇总。":"可切换日期或版本，稍后刷新。"}</p></div>}
      </article>
      <article><div className="qtitle"><h2>需要关注</h2><small>{demo?"合成样本":"本地样本"} · 全部时间</small></div>
        <button className="qrow" onClick={()=>go(7)}><span>验证通过的候选</span><b>{pending.length} →</b></button>
        <button className="qrow" onClick={()=>go(3)}><span>重复问题组</span><b>{queue.filter(x=>x.count>1).length} →</b></button>
        <button className="qrow" onClick={()=>go(5)}><span>策略冲突涉及的记录</span><b>{assessments(s).conflicts.size} →</b></button>
        <button className="qrow" onClick={()=>go(0)}><span>本地问答与抽查</span><b>{s.samples.length} →</b></button>
      </article>
      <article><h2>执行与调用</h2>{q.breakdown.map(t=><div className="qrow" key={t.key}><b>{t.name}</b><span>{t.done} 完成 · {t.failed} 失败 · {t.stopped} 停止</span></div>)}
        {q.tools.slice(0,5).map(t=><div className="qrow" key={t.key}><span>{t.name}</span><span>{t.failed} / {t.ok+t.failed} 次报错</span></div>)}
      </article>
      <article><h2>交付与经营</h2><div className="qrow"><span>用户表示无需再问</span><b>{q.clarify} 次</b></div><div className="qrow"><span>已核验成片</span><b>{q.verified}</b></div>
        <div className="qrow"><span>试验结论</span><span>{q.keep} 保留 · {q.stop} 终止 · {q.extend} 延长</span></div>
        <p>成片仅计算通过文件核验的任务。试验结论来自实际记录，不能据此判断营收或业务目标达成。</p></article>
    </div>
    <details className="metricNote"><summary>指标口径与数据范围</summary><p>团队统计与本地审核分开。按各执行通道终态记录计数，同一目标可包含多次任务。工具无报错率只计算有明确结果的工具及技能读取。纠正信号来自本机对用户输入开头的固定短语匹配，仅供排查。对话耗时和费用以已记录的对话轮次为分母，不含后台任务。使用次数不能换算为用户数。未采集的字段不推算。</p></details>
  </>;
}

export function Findings({s,go,report,review=false,teamOnly=false}:Props&{review?:boolean;teamOnly?:boolean}){
  const q=totals(report?.rows??[],7,"");
  const issues=[...q.breakdown,...q.tools].filter(t=>t.failed>=(review?3:1)).sort((a,b)=>b.failed-a.failed);
  const comparison=review&&compareReleases(report?.rows??[]);
  if(teamOnly&&!issues.length)return null;
  const local=teamOnly?[]:clusters(s).filter(x=>!review||x.members.length>=2);
  return <div className="findings">
    {review&&<article className="compareRelease"><h2>版本对照 · 近 30 天</h2>
      {comparison?<><p>{comparison.from} → {comparison.to}　{report?.status==="demo"?"模拟统计":"团队汇总"}</p>
        {comparison.changes.map(({a,b,delta})=><div className="qrow" key={a.name}>
          <b>{a.name}</b><span>{a.count}/{a.n} → {b.count}/{b.n}</span>
          <span className={delta===null?"":delta>0?"red":delta<0?"mint":""}>{delta===null?"样本不足":(delta>0?"+":"")+delta.toFixed(1)+" 个百分点"}</span>
        </div>)}
        <small>分母为各自的任务、调用或用户输入数。两版各满 20 条才展示差值。用户和任务构成可能不同，变化仅供复查。</small></>:
        <p>待两个客户端版本都有汇总后，自动比较同一指标的变化。</p>}
    </article>}
    <h2>{review?"建议验证的改进":teamOnly?"团队失败统计 · 近 7 天":"自动归组"}</h2>
    <p>团队只提供汇总。本地案例保留在本机，按首个报错或反馈归组，关联不等于原因。</p>
    {issues.map(t=><article key={t.key}><div className="qtitle"><b>{t.name}</b><small>{report?.status==="demo"?"模拟":"团队"} · 近 7 天 · {t.failed} 次失败</small></div>
      <p>{remedy(t.key)}</p>{teamOnly&&<button onClick={()=>go(0)}>查找本机复现案例</button>}
      {review&&<small>复测标准 · 相同场景的失败率下降，原本成功的对照仍然通过。需用本机案例复现。</small>}</article>)}
    {local.map(x=><article key={x.label}><div className="qtitle"><b>{x.label}</b><small>本地 · {x.count} 次信号 · {x.members.length} 个样本</small></div>
      <p>{x.fix}</p><div className="row chips">{x.members.slice(0,6).map(m=><button key={m.id} onClick={()=>go(0,m.id)}>#{m.id} 查看案例</button>)}</div></article>)}
    {!local.length&&!issues.length&&<p>目前没有达到条件的问题组。</p>}
  </div>;
}
