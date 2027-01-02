import {useState} from "react";
import {clock,Notice,useLoad,type Api} from "./common";
type Evidence={mid:string;at:number|null;source:string;date:string;text:string};
type Follow=Evidence & {id:string;kind:string;status:string;label:string;note:string;owner:string;due:string;evidence?:Evidence[]};
const groups={insights:"相关线索",decisions:"决定",promises:"待办",issues:"问题"};
export function Review({api,visit}:{api:Api;visit:(id:string,t?:number)=>void}){
 const query=useLoad(()=>api.call<{rows:Follow[];statuses:Record<string,string[]>}>("review"),"");
 const [group,select]=useState("decisions"),[q,search]=useState(""),[filter,show]=useState(""),[busy,set]=useState(false),[error,fail]=useState("");
 const rows=query.data?.rows||[],options=query.data?.statuses[group]||[];
 const list=rows.filter(x=>x.kind===group&&(!filter||x.status===filter)&&[x.text,x.owner,x.note,x.source].join(" ").includes(q.trim()));
 async function save(op:string,body:Record<string,unknown>){
  set(true);fail("");try{await api.call(op,"",body);query.retry();return true}catch(e){fail(String(e));return false}finally{set(false)}
 }
 return <div className="mt-review mt-scroll"><div className="mt-row"><div className="mt-tabs">{Object.entries(groups).map(([k,name])=><button key={k} aria-pressed={group===k} onClick={()=>{select(k);show("")}}>{name} {rows.filter(r=>r.kind===k).length}</button>)}</div>
 <select aria-label="跟进状态" value={filter} onChange={e=>show(e.target.value)}><option value="">全部状态</option>{options.map(x=><option key={x}>{x}</option>)}</select>
 <input type="search" value={q} onChange={e=>search(e.target.value)} placeholder="搜索会议、负责人和原话"/></div>
 <Notice error={error||query.error} retry={query.retry}/>
 {group==="issues"&&<form className="mt-row" onSubmit={async e=>{e.preventDefault();const el=e.currentTarget,f=new FormData(el);if(await save("issue",{text:f.get("text"),source:f.get("source")}))el.reset()}}><input required name="text" placeholder="待核实的问题"/><input required name="source" placeholder="来源"/><button disabled={busy}>收录问题</button></form>}
 {!list.length&&<p>{!query.data?"正在读取会议…":"当前范围暂无记录。"}</p>}
 {list.map(r=><article key={r.id}><small>{r.label}</small><h3>{r.text}</h3>
 {(r.evidence||[r]).map((x,i)=><div key={i}>{r.evidence&&<p>{x.text}</p>}<button disabled={!x.mid} className="mt-time" onClick={()=>visit(x.mid,x.at??undefined)}>{x.source} · {x.date.slice(0,10)} {x.at!=null?clock(x.at):""} ↗</button></div>)}
 <form className="mt-wrap" onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);void save("follow",{id:r.id,status:f.get("status"),note:f.get("note"),owner:r.owner,due:r.due})}}>
 <small>{[r.owner,r.due].filter(Boolean).join(" · ")}</small><select name="status" aria-label="状态" defaultValue={r.status}>{options.map(x=><option key={x}>{x}</option>)}</select><input placeholder="跟进备注" name="note" defaultValue={r.note}/><button disabled={busy}>保存跟进</button></form></article>)}</div>
}
