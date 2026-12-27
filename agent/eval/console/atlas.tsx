import {useState,useEffect} from "react";
import type {inventory} from "./inventory";
import type {Store} from "./domain";
import {catalog, type Entry} from "./catalog";

export function Atlas({s,demo,go,manage,prompt,ids,inspect}:{inspect:(run:string,call:number)=>void;ids:string[];prompt:(id:string)=>void;manage:(id:string)=>void;s:Store;demo:boolean;go:(tab:number,id?:number)=>void}){
  const [data,setData]=useState<ReturnType<typeof inventory>&{usage?:Record<string,{count:number;run:string;call:number}>}>(),[err,setErr]=useState("");
  const cacheKey="atlas."+String(demo)
  const prev=JSON.parse(sessionStorage.getItem(cacheKey)||"{}")
  const [key,setKey]=useState<string>(prev.key||""),[q,search]=useState<string>(prev.q||""),[kind,pick]=useState<string>(prev.kind||"技能"),[tick,refresh]=useState(0);
  const [only,setOnly]=useState<boolean>(!!prev.only);
  const saveView=(id:string)=>{sessionStorage.setItem(cacheKey,JSON.stringify({key:"技能|"+id,q,kind,only}));manage(id)}
  useEffect(()=>{
    let live=true;
    setErr("");
    fetch("/api",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({space:demo?"demo":"local",inventory:true})})
      .then(r=>{if(!r.ok)throw Error();return r.json()}).then(d=>{if(live)setData(d)}).catch(()=>{if(live)setErr("未能读取目录，请刷新重试")});
    return ()=>{live=false};
  },[tick,demo]);
  const all=catalog(s,data?.rows??[]).filter(x=>x.kind!=="规则"||x.id!=="ERRAND_SYSTEM");
  const usage=(b:Entry)=>data?.usage?.[b.kind+"|"+b.id];
  const rows=all.filter(b=>(kind==="全部"||b.kind===kind)&&(!only||(!b.cases.length&&!usage(b)))&&[b.id,b.name,b.origin].join(" ").toLowerCase().includes(q.toLowerCase()));
  const id=(b:Entry)=>b.kind+"|"+b.id;
  const b=rows.find(x=>id(x)===key)??rows[0];
  const hit=b&&usage(b);
  const remember=()=>sessionStorage.setItem(cacheKey,JSON.stringify({key:b?id(b):key,q,kind,only}));
  const traces=s.samples.filter(x=>x.status!=="excluded"&&x.flow);
  return <>
    <div className="source"><div><b>{demo?"示例仅列仓库定义和模拟记录":"仓库定义、本机安装和历史记录"}</b>
      <p>{traces.length} 条有轨迹，{traces.filter(x=>x.flow?.partial).length} 条仅部分记录。工具包含常用内置项和本机轨迹中出现的动态项。</p>
      <small>开关按本机配置判断，运行中的客户端版本和权限可能不同。未记录不代表从未使用。</small></div>
      <button onClick={()=>refresh(tick+1)}>刷新目录</button></div>
    {err&&<p className="red">{err}</p>}{data?.warnings.map(w=><p key={w} className="warn">{w}</p>)}
    <div className="filters">{["全部",...new Set(all.map(x=>x.kind))].map(k=><button key={k} aria-pressed={kind===k} onClick={()=>pick(k)}>{k}<b>{all.filter(x=>k==="全部"||x.kind===k).length}</b></button>)}</div>
    <div className="layout"><aside>
      <div className="search"><input placeholder="搜索名称或标识" aria-label="搜索能力" value={q} onChange={e=>search(e.target.value)}/></div>
      <label className="checkbox inner"><input type="checkbox" checked={only} onChange={()=>setOnly(!only)}/>仅看没有参与记录的能力</label>
      <div className="scroll">{rows.map(x=><button key={id(x)} className="item" aria-pressed={x===b} onClick={()=>setKey(id(x))}>
        <div>{x.origin}<em className={x.status==="已启用"?"mint":""}>{x.status}</em></div>
        <p>{x.name}</p><small>{usage(x)?usage(x)!.count+" 个本机任务":x.cases.length?x.cases.length+" 条关联回答":"暂无参与记录"}</small></button>)}</div>
    </aside>
    {b?<section><div className="row"><span className="tag">{b.kind}</span><code>{b.id}</code></div>
      <div className="iq-top"><h2>{b.name}</h2>
        {((b.kind==="规则" || b.kind==="工具" && b.origin==="内置") && ids.includes("prompt/"+(b.kind==="工具"?"tool.":"")+b.id))&&<button onClick={()=>{remember();prompt("prompt/"+(b.kind==="工具"?"tool.":"")+b.id)}}>编辑对应提示词</button>}{b.kind==="技能"&&b.origin==="内置"&&<button className="primary" onClick={()=>saveView(b.id)}>阅读与维护</button>}</div><small>{b.origin} · {b.status} {b.rev&&" · 文件摘要 "+b.rev}</small>
      {hit&&<div className="lp-controls row"><b>最近采集的 {hit.count} 个任务{b.kind==="工具"?"请求调用了此工具":"使用了此内容"}</b><button onClick={()=>{remember();inspect(hit.run,hit.call)}}>查看最近请求</button></div>}
      {!!b.cases.length&&<><h3>已收集案例</h3><div className="stats"><div>{b.kind==="工具"?"初始提供":"目录或手选"}<b>{b.offered||"—"}</b></div><div>参与回答<b>{b.cases.length||"—"}</b></div>
        <div>关联纠正<b>{b.cases.filter(x=>x.status==="accepted"&&x.issue!=="判断正确").length}</b></div><div>调用报错<b>{b.failed}</b></div></div>
      <small>按去重后的样本统计。参与统计包含失败尝试。横线表示没有对应证据。</small></>}
      {!!b.revs.size&&<p className="subtle">历史加载摘要　{[...b.revs].join("、")}</p>}
      {!!b.cases.length&&<h3>关联回答</h3>}
      {b.cases.map(x=><button className="ref" key={x.id} onClick={()=>go(0,x.id)}>#{x.id}　{x.question}</button>)}
      {!hit&&!b.cases.length&&<p className="subtle">{b.offered?"已提供给模型，未发现参与记录。":"没有可匹配的参与记录，可检查是否启用以及记录是否完整。"}</p>}
    </section>:<section className="empty">{data?"没有匹配的能力":"正在读取目录…"}</section>}</div>
  </>;
}
