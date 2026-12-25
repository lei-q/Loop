import {useState,useEffect} from "react";
import type {inventory} from "./inventory";
import type {Store} from "./domain";
import {catalog, type Entry} from "./catalog";
import {KnowledgeView} from "./knowledge-view";

export function Atlas({s,demo,go,openCloud,openLens}:{s:Store;demo:boolean;go:(tab:number,id?:number)=>void;
  openCloud:(id:string,bundle:string)=>void;openLens:(trace:string)=>void}){
  const storage = demo ? "demo-atlas" : "local-atlas";
  const [phone,showPhone]=useState(sessionStorage.getItem(storage)==="phone");
  function change(active:boolean){showPhone(active);sessionStorage.setItem(storage,active?"phone":"catalog")}
  const [data,setData]=useState<ReturnType<typeof inventory>>(),[err,setErr]=useState("");
  const [key,setKey]=useState(""),[q,search]=useState(""),[kind,pick]=useState("技能"),[tick,refresh]=useState(0);
  const [only,setOnly]=useState(false);
  useEffect(()=>{
    let live=true;
    setErr("");
    fetch("/api",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({space:demo?"demo":"local",inventory:true})})
      .then(r=>{if(!r.ok)throw Error();return r.json()}).then(d=>{if(live)setData(d)}).catch(()=>{if(live)setErr("未能读取目录，请刷新重试")});
    return ()=>{live=false};
  },[tick,demo]);
  const all=catalog(s,data?.rows??[]);
  const rows=all.filter(b=>(kind==="全部"||b.kind===kind)&&(!only||!b.cases.length)&&[b.id,b.name,b.origin].join(" ").toLowerCase().includes(q.toLowerCase()));
  const id=(b:Entry)=>b.kind+"|"+b.id;
  const b=rows.find(x=>id(x)===key)??rows[0];
  const traces=s.samples.filter(x=>x.status!=="excluded"&&x.flow);
  return <>
    <div className="filters"><button aria-pressed={!phone} onClick={()=>change(false)}>能力目录</button>
      <button aria-pressed={phone} onClick={()=>change(true)}>应用知识</button></div>
    {phone ? <KnowledgeView demo={demo} openCloud={openCloud} openLens={openLens}/> : <>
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
        <p>{x.name}</p><small>{x.cases.length?x.cases.length+" 条关联回答":"暂无参与记录"}</small></button>)}</div>
    </aside>
    {b?<section><div className="row"><span className="tag">{b.kind}</span><code>{b.id}</code></div>
      <h2>{b.name}</h2><small>{b.origin} · {b.status} {b.rev&&" · 文件摘要 "+b.rev}</small>
      <div className="stats"><div>{b.kind==="工具"?"初始提供":"目录或手选"}<b>{b.offered||"—"}</b></div><div>参与回答<b>{b.cases.length||"—"}</b></div>
        <div>关联纠正<b>{b.cases.filter(x=>x.status==="accepted"&&x.issue!=="判断正确").length}</b></div><div>调用报错<b>{b.failed}</b></div></div>
      <small>按去重后的样本统计。参与统计包含失败尝试。横线表示没有对应证据。</small>
      {!!b.revs.size&&<p className="subtle">历史加载摘要　{[...b.revs].join("、")}</p>}
      <h3>关联回答</h3>
      {b.cases.map(x=><button className="ref" key={x.id} onClick={()=>go(0,x.id)}>#{x.id}　{x.question}</button>)}
      {!b.cases.length&&<p className="subtle">{b.offered?"已提供给模型，未发现参与记录。":"没有可匹配的参与记录，可检查是否启用以及记录是否完整。"}</p>}
    </section>:<section className="empty">{data?"没有匹配的能力":"正在读取目录…"}</section>}</div>
    </>}
  </>;
}
