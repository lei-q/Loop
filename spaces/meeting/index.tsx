import {useEffect,useRef,useState} from "react";
import type {SpaceProps} from "../sdk";
import {clock,day,Modal,Notice,Text,useLoad,type Api,type Body,type Detail,type Prefs,type Row,type State} from "./common";
import {Reader} from "./Detail";
import {Recording,Settings,Setup} from "./Capture";
import {Review} from "./Review";
import "./meeting.css";

const defaults={q:"",scope:"全部",from:"",to:"",category:"",projects:"",tags:"",participants:"",filters:false};
const memory={id:"",filter:defaults,scroll:0};
const facets={projects:"项目",category:"类型",participants:"发言人",tags:"标签"};
const statuses:Record<string,string>={processing:"转写中",unprocessed:"待转写",failed:"转写失败",recording:"录音中"};
const aiOps=["minutes","proofread","translate","insights","chat"];
type Report={ids:string[];skipped:number;errors:string[]};

export default function Meeting(props:SpaceProps){
 return props.meeting?<Workspace api={props.meeting} {...props}/>:<p>此版本暂不支持会议，请更新 LOOP 桌面端。</p>
}
function Workspace({api,tab,toast}:SpaceProps&{api:Api}){
 const [state,set]=useState<State>(),[connection,offline]=useState(""),[error,fail]=useState("");
 const [filters,filter]=useState(memory.filter),[id,select]=useState(memory.id),[solo,collapse]=useState(false),[popup,open]=useState(""),[review,show]=useState(tab==="review"),[visit,jump]=useState<{id:string;t?:number}>(),[report,display]=useState<Report>();
 const [refresh,redraw]=useState(0),[busy,pending]=useState(""),[retry,connect]=useState(0),[search,query]=useState(filters.q);
 const lock=useRef(false),list=useRef<HTMLDivElement>(null),accepted=useRef(new Set<string>());
 const [consent,ask]=useState<((yes:boolean)=>void)>();
 const rec=state?.recording;
 const version=String(state?.revision)+"-"+refresh;
 const catalog=useLoad(()=>state?api.call<Row[]>("list","",{q:search}):Promise.resolve([]),version+":"+search);
 const prefs=useLoad(()=>state?api.call<Prefs>("settings"):Promise.resolve(undefined),String(!!state)+refresh);
 const fields=Object.keys(facets) as (keyof typeof facets)[];
 const rows=catalog.data||[];
 const visible=rows.filter(r=>(filters.scope==="全部"?!r.archived:filters.scope==="关键"?r.important:filters.scope==="收藏"?r.favorite:r.archived)
 &&(!filters.from||day(r)>=filters.from)&&(!filters.to||day(r)<=filters.to)&&fields.every(k=>!filters[k]||[r[k]].flat().includes(filters[k])));
 const current=rec?.id||visit?.id||visible.find(x=>x.id===id)?.id||visible[0]?.id||"";
 const detail=useLoad(()=>current&&!rec&&!review?api.call<Detail>("detail",current):Promise.resolve(undefined),version+":"+current+":"+review+":"+!!rec);
 const selected=detail.data?.id===current?detail.data:undefined;
 const active=state?.runtime;
 useEffect(()=>{memory.filter=filters;const t=setTimeout(()=>query(filters.q),180);return()=>clearTimeout(t)},[filters]);
 useEffect(()=>{memory.id=id},[id]);
 useEffect(()=>{if(list.current&&rows.length)list.current.scrollTop=memory.scroll},[!!rows.length,review,!!rec,solo]);
 useEffect(()=>{
   let closed=false,timer=0;
   async function poll(){
     try{
       const next=await api.call<State>("state");
       if(closed)return;
       set(next);offline("");
       if(next.runtime.restart)redraw(n=>n+1);
       timer=window.setTimeout(poll,next.recording?380:next.runtime.restart?50:1250);
     }catch(e){if(!closed)offline(String(e))}
   }
   void poll();return()=>{closed=true;clearTimeout(timer)}
 },[retry,api]);
 useEffect(()=>{if(tab==="new"&&active&&!rec)newCapture(false)},[!!active,tab]);
 useEffect(()=>{if(tab==="review")show(true);if(tab==="list")show(false)},[tab]);
 function choose(mid:string){select(mid);fail("");jump(undefined);show(false)}
 function newCapture(screen:boolean){
   fail("");
   if(!active?.available){open("settings");return}
   if(state?.models==="idle")void api.call("prepare").catch(e=>fail(String(e)));
   open(screen?"screen":"start")
 }
 function update(next:Partial<typeof defaults>){filter({...filters,...next});if(list.current)list.current.scrollTop=0;memory.scroll=0}
 async function act(op:string,body:Body={},message?:string){
   if(lock.current)return false;
   lock.current=true;pending(op);fail("");
   try{
     if(aiOps.includes(op)&&!accepted.current.has(current)){
       const yes=await new Promise<boolean>(resolve=>ask(()=>resolve));
       if(!yes)return false;
       accepted.current.add(current)
     }
     const result=await api.call<unknown>(op,current,body);
     if(["export","history","import"].includes(op)&&result==null)return false;
     if(op==="history"||op==="import"){
       const r=result as Report;
       if(r.ids.length){update(defaults);choose(r.ids[0])}
       if(r.errors.length||r.skipped||!r.ids.length)display(r);
       else toast("已导入 "+r.ids.length+" 场会议")
     }
     if(op==="stop"){update(defaults);choose((result as {id:string}).id)}
     if(op==="delete"){choose("");collapse(false)}
     if(op==="start"||op==="pause"||op==="stop"||op==="install"||op==="prepare")connect(n=>n+1);
     if(message)toast(message);
     if(!["mark","flash","pause","export"].includes(op))redraw(n=>n+1);
     return true;
   }catch(e){fail(String(e));return false}finally{lock.current=false;pending("")}
 }
 const common={api,act,error,busy:!!busy,state:state!,close:()=>{open("");fail("")}};
 function accept(yes:boolean){consent?.(yes);ask(undefined)}
 const empty=!!search||fields.some(k=>filters[k])||filters.from||filters.to||filters.scope!=="全部";
 return <div className="mt-space">
 <header className="mt-head"><h1>会议</h1>
 {!rec&&<><button aria-pressed={review} onClick={()=>{show(!review);fail("");jump(undefined)}}>{review?"返回会议":"跨会议复盘"}</button>
 <div className="mt-fill"/>
 <button disabled={!state} onClick={()=>{fail("");open("settings")}}>设置</button>
 <button disabled={!state||!!busy} onClick={()=>open("import")}>导入</button>
 <button disabled={!state||!!busy} onClick={()=>newCapture(true)}>录屏会议</button>
 <button className="mt-primary" disabled={!state||!!busy} onClick={()=>newCapture(false)}>●　新建会议</button></>}
 </header>
 {connection?<Notice error={connection} retry={()=>connect(n=>n+1)}/>:!state?<p>正在连接本地会议引擎…</p>:<>
 {active?.stage&&<p className="mt-status">{active.stage}…</p>}
 {busy&&["history","import","insights","chat","export"].includes(busy)&&<div role="status" className="mt-status">{{history:"正在复制历史会议",import:"正在导入素材",insights:"正在核对原话",chat:"正在回答",export:"正在生成导出文件"}[busy]}…</div>}
 {rec?<><Notice error={error}/><Recording r={rec} act={act} busy={!!busy} words={prefs.data?.words||[]}/></>:review?<Review api={api} visit={(id,t)=>{jump({id,t});show(false)}}/>:<>
 {visit&&<div className="mt-row"><button onClick={()=>{jump(undefined);show(true)}}>‹ 返回跨会议复盘</button></div>}
 <div className={"mt-grid"+(solo||visit?" mt-solo":"")}>
 {!solo&&!visit&&<aside>
 <div className="mt-row"><input aria-label="搜索会议" type="search" value={filters.q} onChange={e=>update({q:e.target.value})} placeholder="搜索会议、原话、发言人"/><button onClick={()=>update({filters:!filters.filters})} aria-pressed={filters.filters}>筛选{fields.some(k=>filters[k])||filters.from||filters.to?" ·":""}</button></div>
 <div className="mt-seg">{["全部","关键","收藏","已归档"].map(s=><button key={s} aria-pressed={filters.scope===s} onClick={()=>update({scope:s})}>{s}</button>)}</div>
 {filters.filters&&<div className="mt-facets">{fields.map(k=><select key={k} aria-label={facets[k]} value={filters[k]} onChange={e=>update({[k]:e.target.value})}><option value="">全部{facets[k]}</option>{[...new Set([filters[k],...rows.flatMap(r=>r[k])])].filter(Boolean).map(x=><option key={x}>{x}</option>)}</select>)}
 <label>开始<input type="date" value={filters.from} onChange={e=>update({from:e.target.value})}/></label><label>结束<input type="date" value={filters.to} onChange={e=>update({to:e.target.value})}/></label><button onClick={()=>update(defaults)}>清空筛选</button></div>}
 <div className="mt-list mt-scroll" ref={list} onScroll={e=>memory.scroll=e.currentTarget.scrollTop}>
 {visible.map((r,i)=><div key={r.id}>{(!i||day(r)!==day(visible[i-1]))&&<div className="mt-date">{day(r)}{!i&&<span>共 {visible.length} 场</span>}</div>}
 <button className="mt-item" aria-pressed={r.id===current} onClick={()=>choose(r.id)}>
 <b>{r.favorite?"★ ":""}{r.important?"◆ ":""}<Text value={r.title} q={filters.q}/></b>
 <span>{[r.created.slice(11,16),r.duration!=null?clock(r.duration):"时长未知",r.people?r.people+" 人":"",statuses[r.status],state.ai[r.id]?.status==="running"?"AI 整理中":""].filter(Boolean).join(" · ")}</span>
 {!!(r.category||r.projects.length)&&<span>{[...r.projects,r.category].filter(Boolean).join(" / ")}</span>}</button></div>)}</div>
 </aside>}
 {catalog.error||detail.error?<div><button onClick={()=>collapse(false)}>展开列表</button><Notice error={catalog.error||detail.error} retry={()=>redraw(n=>n+1)}/></div>:selected?<Reader key={selected.id} {...common} d={selected} q={filters.q} initialTime={visit?.t} collapse={()=>visit?jump(undefined):collapse(!solo)} collapsed={solo||!!visit}/>:current?<p>正在读取会议…</p>:<div className="mt-empty">
 <Notice error={error}/>
 <h2>{empty?"没有符合条件的会议":"还没有会议记录"}</h2>
 {empty?<button onClick={()=>{update(defaults);collapse(false)}}>清空筛选</button>:<>
 <p>{active?.available?"开始录音，或导入一场已有会议。":"浏览会声历史会议无需下载语音模型。"}</p>
 <div className="mt-row"><button onClick={()=>act("history")} disabled={!!busy}>导入会声历史会议</button>{!active?.available&&<button className="mt-primary" onClick={()=>open("settings")}>安装会议组件</button>}</div></>}</div>}
 </div></>}
 {popup==="settings"&&<Settings {...common}/>}
 {(popup==="start"||popup==="screen")&&!rec&&<Setup {...common} screen={popup==="screen"}/>}
 {popup==="import"&&<Modal title="导入会议" close={common.close}><Notice error={error}/>
 <p>音视频文件将加入本地转写队列。会声历史会议按原目录复制，跳过重复会议和独立视频。</p>
 <div className="mt-wrap"><button disabled={!!busy} onClick={async()=>{if(!active?.available){open("settings");return}if(await act("import",{language:prefs.data?.language||"zh"}))open("")}}>{active?.available?"选择音频或视频":"安装语音组件"}</button>
 <button disabled={!!busy} onClick={async()=>{if(await act("history"))open("")}}>导入会声历史会议</button></div></Modal>}
 {report&&<Modal title="导入结果" close={()=>display(undefined)}><p>已导入 {report.ids.length} 场，跳过 {report.skipped} 场，失败 {report.errors.length} 场。</p>{report.errors.map((e,i)=><p key={i}>{e}</p>)}{!report.ids.length&&!report.skipped&&!report.errors.length&&<p>请选择会声 data、recordings、favorites 或单场会议目录。</p>}</Modal>}
 {consent&&<Modal title="使用 LOOP 对话模型" close={()=>accept(false)}><p>本次及本页后续的 AI 操作会把这场会议的文字、热词和相关提问发给已配置的模型服务。原始音视频留在本机。</p><footer><button onClick={()=>accept(false)}>取消</button><button className="mt-primary" onClick={()=>accept(true)}>允许本场会议</button></footer></Modal>}
 </>}
 </div>
}

