import {useState} from "react";
import {Modal,Notice,Time,useLoad,type Action,type Api,type Detail,type Item,type Minutes} from "./common";

type Props={d:Detail;api:Api;act:Action;seek:(t:number)=>void;busy:boolean;error:string};
const groups={decisions:"决定",todos:"待办",issues:"待解决的问题",topics:"议题"};
type Group=keyof typeof groups;
const keys=Object.keys(groups) as Group[];

export function Summary({d,api,act,seek,busy,error}:Props){
 const [popup,open]=useState(""),[draft,edit]=useState<Minutes>();
 const m=d.minutes?.data;
 const versions=useLoad(()=>popup==="历史版本"?api.call<{id:string;kind:string;at:string;data:Minutes}[]>("versions",d.id):Promise.resolve([]),popup);
 const [feedback,write]=useState("");
 if(!m)return <div className="mt-empty"><h3>文字稿已就绪</h3><p>生成摘要、决定和待办，可按时间回听原话。</p>
 <button className="mt-primary" disabled={busy} onClick={()=>act("minutes")}>生成纪要</button></div>;
 function patch(k:Group,i:number,change:Partial<Item>|null){
   if(!draft)return;
   const items=[...(draft[k]||[])];
   if(change)items[i]={...items[i],...change};else items.splice(i,1);
   edit({...draft,[k]:items})
 }
 return <>
 {d.minutes_stale&&<p className="mt-warn">文字稿已修改，现有纪要基于较早版本。</p>}
 {d.minutes?.incomplete&&<p className="mt-warn">{d.minutes.incomplete}</p>}
 <div className="mt-row mt-actions"><small>{d.minutes?.model||"会议纪要"}</small><button onClick={()=>{edit(m);open("编辑纪要")}}>编辑纪要</button><button onClick={()=>open("历史版本")}>历史版本</button><button disabled={busy} onClick={()=>open("重新生成")}>重新生成</button></div>
 {m.headline&&<h2 className="mt-headline">{m.headline}</h2>}
 <p className="mt-text">{(m.summary||"").split("**").map((t,i)=>i%2?<strong key={i}>{t}</strong>:t)}</p>
 {keys.map(k=>!!m[k]?.length&&<section key={k}><h3>{groups[k]} <small>{m[k].length} 项</small></h3>
 {m[k].map((x,i)=>{const task=k==="todos"?d.task_state?.[i]:undefined;return <div key={i} className="mt-entry">
 {task&&<input aria-label={"完成 "+x.task} disabled={busy} type="checkbox" checked={task.done} onChange={e=>act("task",{key:task.key,done:e.target.checked})}/>}
 <div className={task?.done?"mt-done":x.important?"mt-important":""}>{x.title&&<b>{x.title}　</b>}{x.text||x.task||x.summary}
 {(x.owner||x.due)&&<small>　{[x.owner,x.due].filter(Boolean).join(" · ")}</small>}</div><Time at={x.start_sec} seek={seek}/></div>})}</section>)}
 {popup&&<Modal title={popup} close={()=>open("")}>
 <Notice error={error||versions.error}/>
 {popup==="历史版本"&&<>{versions.data?.map((v,i)=><article key={v.id}><div className="mt-row"><b>{v.kind}</b><small>{v.at?.replace("T"," ").slice(0,16)}</small>{i>0?<button disabled={busy} onClick={async()=>{if(await act("saveMinutes",{restore:v.id,revision:d.minutes_revision},"已恢复纪要"))open("")}}>恢复此版本</button>:<small>当前版本</small>}</div><p>{v.data.headline||v.data.summary}</p></article>)}</>}
 {popup==="重新生成"&&<><p>新纪要将替换当前内容，旧版可在历史版本中恢复。</p><textarea value={feedback} onChange={e=>write(e.target.value)} placeholder="可选，写下需要修订的地方"/><footer><button onClick={()=>open("")}>取消</button><button disabled={busy} className="mt-primary" onClick={async()=>{if(await act("minutes",{feedback}))open("")}}>确认生成</button></footer></>}
 {popup==="编辑纪要"&&draft&&<>
 <label>一句话结论<input value={draft.headline||""} onChange={e=>edit({...draft,headline:e.target.value})}/></label>
 <label>摘要<textarea rows={4} value={draft.summary} onChange={e=>edit({...draft,summary:e.target.value})}/></label>
 {keys.map(k=><section key={k}><h3>{groups[k]}</h3>{draft[k]?.map((x,i)=><div key={i} className="mt-edit">
 {k==="topics"&&<input aria-label="议题标题" value={x.title||""} onChange={e=>patch(k,i,{title:e.target.value})}/>}
 <textarea aria-label={groups[k]+"内容"} value={x.text??x.task??x.summary??""} onChange={e=>patch(k,i,{[k==="todos"?"task":k==="topics"?"summary":"text"]:e.target.value})}/>
 {k==="todos"&&<div className="mt-row"><input value={x.owner||""} onChange={e=>patch(k,i,{owner:e.target.value})} placeholder="负责人"/><input value={x.due||""} onChange={e=>patch(k,i,{due:e.target.value})} placeholder="截止时间"/></div>}
 <div className="mt-row"><label>秒<input type="number" min="0" max={d.duration||undefined} value={x.start_sec??0} onChange={e=>patch(k,i,{start_sec:+e.target.value})}/></label><label><input type="checkbox" checked={!!x.important} onChange={e=>patch(k,i,{important:e.target.checked})}/>关键</label>
 <button onClick={()=>patch(k,i,null)}>删除条目</button></div></div>)}<button onClick={()=>patch(k,draft[k]?.length||0,{start_sec:0,...(k==="todos"?{owner:"",due:"",task:""}:k==="topics"?{title:"",summary:""}:{text:""})})}>＋ 添加{groups[k]}</button></section>)}
 <footer><button onClick={()=>open("")}>取消</button><button className="mt-primary" disabled={busy||!draft.summary.trim()} onClick={async()=>{if(await act("saveMinutes",{data:draft,revision:d.minutes_revision},"纪要已保存"))open("")}}>保存纪要</button></footer></>}
 </Modal>}
 </>
}

export function Analysis({d,api,act,seek,busy}:Props){
 const terms=useLoad(()=>api.call<{word:string;count:number;starts:number[]}[]>("terms",d.id),d.id+d.plain);
 const [word,select]=useState("");
 const hit=terms.data?.find(x=>x.word===word);
 const m=d.minutes?.data,tree=m?.diagram;
 return <>
 {tree&&<><h3>结构图</h3><div className="mt-tree"><b>{tree.root}</b><div>{tree.branches.map((v,i)=><div className="mt-branch" key={i}><b>{v.label}</b><p>{v.items.join(v.kind==="chain"?" → ":" · ")}</p></div>)}</div></div></>}
 <div className="mt-row"><h3>会议洞察</h3>{m&&<button disabled={busy} onClick={()=>act("insights",{},"已核对洞察出处")}>分析原话</button>}</div>
 {d.analysis_stale&&<p className="mt-warn">文字稿已变化，请重新分析。</p>}
 {!m?<p>生成纪要后可分析原话。</p>:!m.findings?.length&&<p>暂无可核实的发现。</p>}
 {m?.findings?.map((f,i)=><article key={i}><b>{f.title}</b><p>{f.insight}</p><p>{f.impact} {f.verify}</p>{f.evidence.map((e,j)=><div key={j} className="mt-entry"><div>{e.name}　“{e.text}”</div><Time at={e.start} seek={seek}/></div>)}</article>)}
 <h3>词频</h3><Notice {...terms}/>
 {hit&&<div className="mt-wrap">{hit.word} · {hit.count} 次{hit.starts.map(t=><Time key={t} at={t} seek={seek}/>)}</div>}
 <div className="mt-words">{terms.data?.map(x=><button key={x.word} aria-pressed={x.word===word} onClick={()=>select(x.word)}><span>{x.word}</span><meter value={x.count} max={terms.data![0].count}/>{x.count}</button>)}</div>
 </>
}

export function Chat({d,act,seek,busy}:Props){
 const [q,write]=useState("");
 return <><div className="mt-row"><h3>向这场会议提问</h3>{d.chat.length>0&&<button disabled={busy} onClick={()=>act("clear")}>清空问答</button>}</div>
 {d.chat.map((turn,i)=><article key={i}><b>{turn.q}</b><p className="mt-text">{turn.a.split(/(\b(?:\d+:)?\d{1,2}:\d{2}\b)/).map((x,j)=>j%2?<Time key={j} at={x.split(":").reduce((n,v)=>n*60+Number(v),0)} seek={seek}/>:x)}</p></article>)}
 <form onSubmit={async e=>{e.preventDefault();if(await act("chat",{question:q}))write("")}}>
 <textarea rows={3} value={q} onChange={e=>write(e.target.value)} placeholder="哪些事还没有定下来？"/>
 <footer><button className="mt-primary" disabled={busy||!q.trim()}>{busy?"处理中…":"提问"}</button></footer></form></>
}

