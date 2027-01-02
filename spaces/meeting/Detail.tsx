import {useEffect,useRef,useState} from "react";
import {clock,Modal,Notice,Text,Time,type Api,type Action,type Detail,type State} from "./common";
import {Analysis,Chat,Summary} from "./Minutes";

const tabs=["纪要","文字稿","重点","发言人","问答","分析"];
const split=(s:FormDataEntryValue|null)=>String(s||"").split(/[,，、]/).map(x=>x.trim()).filter(Boolean);
type Props={d:Detail;api:Api;state:State;act:Action;busy:boolean;error:string;q:string;initialTime?:number;collapse:()=>void;collapsed:boolean};
const memory=new Map<string,{tab:string;scroll:number;time:number}>();

function Player({d,api,t,update,audio,seek}:{d:Detail;api:Api;t:number;update:(v:number)=>void;audio:{current:HTMLMediaElement|null};seek:(t:number)=>void}){
 const video=useRef<HTMLVideoElement>(null);
 const [expand,toggle]=useState(true),[error,fail]=useState("");
 const {audio:a,video:v}=d.media;
 const duration=d.duration||audio.current?.duration||0;
 function align(play?:boolean){
   const el=video.current,master=audio.current;
   if(!el||!master||!a)return;
   const [x,y]=[...d.vmap].reverse().find(([x])=>x<=master.currentTime)??[0,0];
   const time=Math.max(0,y+master.currentTime-x);
   if(Math.abs(time-el.currentTime)>.25)el.currentTime=time;
   if(play===true)void el.play().catch(()=>fail("视频无法播放，可继续听原声"));
   if(play===false)el.pause();
 }
 function bind(el:HTMLMediaElement|null){
   audio.current=el;
 }
 const events={onLoadedMetadata:()=>{if(audio.current&&t>0)audio.current.currentTime=t;align()},onPlay:()=>align(true),onPause:()=>align(false),onSeeked:()=>align(),onTimeUpdate:()=>{update(audio.current?.currentTime||0);align()},onError:()=>fail("媒体无法播放，请检查本机文件或编码格式")};
 return <div className="mt-player">
 {v&&<video ref={a?video:bind} hidden={!expand} muted={!!a} src={api.media(v)} {...a?{onLoadedMetadata:()=>align(),onError:()=>fail("视频无法播放")}:events}/>}
 {a&&<audio ref={bind} src={api.media(a)} {...events}/>}
 {a||v?<div className="mt-row"><button aria-label={audio.current?.paused===false?"暂停回放":"播放原声"} onClick={()=>{const el=audio.current;if(!el)return;if(el.paused)void el.play().then(()=>update(el.currentTime+.00001)).catch(()=>fail("无法播放此文件"));else{el.pause();update(el.currentTime+.00002)}}}>{audio.current?.paused===false?"Ⅱ":"▶"}</button>
 <small>{clock(t)}</small><div className="mt-track">
 {duration>0&&d.segments.map(([p,start,end],i)=><i key={i} className={"mt-c"+p%4} style={{left:start/duration*100+"%",width:(end-start)/duration*100+"%"}}/>)}
 {duration>0&&d.marks.filter(m=>m.status==="on").map((m,i)=><em key={i} style={{left:Math.min(100,m.start/duration*100)+"%"}}/>)}
 <input type="range" aria-label="回放位置" min={0} max={duration||1} step={.1} value={t} onChange={e=>{const x=Number(e.target.value);if(audio.current)audio.current.currentTime=x;update(x)}}/></div><small>{duration?clock(duration):"—"}</small>
 {v&&<button onClick={()=>toggle(!expand)}>{expand?"收起视频":"显示视频"}</button>}</div>:<small>无可用回放文件</small>}
 <Notice error={error}/>
 {!!d.chapters?.length&&<div className="mt-chapters">{d.chapters.map((c,i)=><button key={i} aria-pressed={c.start<=t&&(!d.chapters[i+1]||t<d.chapters[i+1].start)} onClick={()=>seek(c.start)}>{c.label}</button>)}</div>}
 </div>
}

export function Reader({d,api,state,act,busy,error,q,initialTime,collapse,collapsed}:Props){
 const old=memory.get(d.id);
 const [tab,select]=useState(initialTime!=null?"文字稿":old?.tab||"纪要"),[popup,open]=useState(""),[original,show]=useState(false),[raw,md]=useState(false);
 const [t,update]=useState(initialTime??old?.time??0),[warning,warn]=useState(""),[idx,setIdx]=useState(0),[note,write]=useState("");
 const audio=useRef<HTMLMediaElement|null>(null),scroller=useRef<HTMLDivElement>(null);
 const ai=state.ai[d.id],pending=ai?.status==="running"||d.status==="processing",locked=busy||pending;
 const draft=d.paragraphs[idx];
 useEffect(()=>{
   if(scroller.current)scroller.current.scrollTop=old?.scroll||0;
   if(initialTime!=null)scroller.current?.querySelector(".mt-reading")?.scrollIntoView({block:"center"})
 },[]);
 useEffect(()=>{memory.set(d.id,{tab,time:t,scroll:scroller.current?.scrollTop||0})},[tab,t,d.id]);
 function seek(at:number){
   update(at);warn("");
   if(audio.current){
     audio.current.currentTime=at;
     void audio.current.play().catch(()=>warn("无法播放，请检查媒体格式"))
   }else{
     select("文字稿");md(false);warn("没有回放文件，已定位文字稿");
     requestAnimationFrame(()=>scroller.current?.querySelector(".mt-reading")?.scrollIntoView({block:"center"}));
   }
 }
 const shared={api,act,d,seek,busy:locked,error};
 const save=async(op:string,body={},msg="已保存")=>{if(await act(op,body,msg))open("")};
 const marks=d.marks.filter(x=>x.status==="on");
 return <div className="mt-reader">
 <div className="mt-row mt-title"><button title={collapsed?"展开列表":"收起列表"} onClick={collapse}>{collapsed?"›":"‹"}</button>
 <h2 title={d.title}>{d.title}</h2><button title={d.favorite?"取消收藏":"收藏"} aria-pressed={d.favorite} disabled={locked} onClick={()=>act("favorite",{on:!d.favorite})}>{d.favorite?"★":"☆"}</button>
 <button onClick={()=>open("会议信息")}>编辑</button><button disabled={d.status!=="done"} onClick={()=>open("导出会议")}>导出</button><button aria-label="更多操作" onClick={()=>open("更多操作")}>•••</button></div>
 <div className="mt-meta">{[d.created.slice(0,16).replace("T"," "),d.people.length?d.people.length+" 位发言人":"",d.category,...d.projects,...d.tags,d.important?"关键会议":"",d.archived?"已归档":""].filter(Boolean).join("　·　")}</div>
 {d.annotation&&<p className="mt-note">{d.annotation}</p>}
 <Player d={d} api={api} t={t} update={update} audio={audio} seek={seek}/>
 <Notice error={warning||error}/>
 {pending&&<p className="mt-status" role="status">{ai?.stage||d.stage||"正在转写"}…</p>}
 {(ai?.status==="error"||d.error)&&<Notice error={ai?.error||d.error} retry={()=>act(ai?.error?ai.task:"process")}/>}
 {d.status!=="done"?<div className="mt-scroll">{!pending&&<button disabled={busy} onClick={()=>act("process")}>重新转写</button>}<pre>{d.live}</pre></div>:<>
 <nav className="mt-tabs">{tabs.map(name=><button key={name} aria-pressed={name===tab} onClick={()=>{select(name);warn("");if(scroller.current)scroller.current.scrollTop=0}}>{name}{name==="重点"&&marks.length?" "+marks.length:""}</button>)}</nav>
 <div className="mt-scroll" ref={scroller} onScroll={e=>memory.set(d.id,{tab,time:t,scroll:e.currentTarget.scrollTop})}>
 {tab==="纪要"&&<Summary {...shared}/>}
 {tab==="分析"&&<Analysis {...shared}/>}
 {tab==="问答"&&<Chat {...shared}/>}
 {tab==="文字稿"&&<>
 <div className="mt-wrap mt-actions">
 <button aria-pressed={!raw&&!original} onClick={()=>{md(false);show(false)}}>当前稿</button><button aria-pressed={!raw&&original} onClick={()=>{md(false);show(true)}}>识别原文</button><button aria-pressed={raw} onClick={()=>md(true)}>Markdown</button>
 <button disabled={locked} onClick={()=>act("proofread")}>AI 校对</button>
 {!!d.correction_examples&&<button disabled={locked} onClick={()=>act("proofread",{similar:true})}>按修改校对</button>}
 {!!d.proofread&&<button disabled={locked} onClick={()=>act("revert")}>撤销校对</button>}
 {["en","ja","ko"].includes(d.language)&&<button disabled={locked} onClick={()=>act("translate")}>翻译成中文</button>}</div>
 {raw?<pre>{d.markdown}</pre>:d.paragraphs.map((line,i)=>{
 const mark=marks.find(m=>m.kind==="手动"&&m.start===line.start&&m.end===line.end);
 return <article key={i} className={t>=line.start&&t<line.end?"mt-reading":""}>
 <div className="mt-row"><b className={"mt-c"+line.p%4}>{d.people[line.p]?.label}</b><Time at={line.start} seek={seek}/><span className="mt-fill"/>
 <button disabled={locked} onClick={()=>{setIdx(i);open("修改发言")}}>编辑</button>
 <button disabled={locked} aria-label={mark?"取消重点":"标为重点"} onClick={()=>act("marks",mark?{action:"remove",id:mark.id}:{action:"add",start:line.start,end:line.end})}>{mark?"★":"☆"}</button></div>
 <button className="mt-speech" onClick={()=>seek(line.start)} onDoubleClick={()=>{if(!locked){setIdx(i);open("修改发言")}}}><Text value={original?line.orig:line.text} q={q}/></button>
 {line.zh&&<p>{line.zh}</p>}</article>})}
 </>}
 {tab==="重点"&&<>
 <form className="mt-row" onSubmit={async e=>{e.preventDefault();if(await act("marks",{action:"add",kind:"闪念",text:note,start:t,end:t+1}))write("")}}>
 <input value={note} onChange={e=>write(e.target.value)} placeholder={"在 "+clock(t)+" 补充记录"}/><button disabled={!note.trim()||locked}>记下</button></form>
 {!d.marks.length&&<p>在文字稿中点 ☆ 标记重点。</p>}
 {d.marks.map(m=><article key={m.id}><div className="mt-row"><Time at={m.start} seek={seek}/><b>{m.kind}</b><span className="mt-fill"/>
 {m.status==="suggested"&&<button disabled={locked} onClick={()=>act("marks",{action:"accept",id:m.id})}>采纳</button>}
 <button disabled={locked} onClick={()=>act("marks",{action:m.status==="suggested"?"dismiss":"remove",id:m.id})}>{m.status==="suggested"?"忽略":"移除"}</button></div><p>{m.text}</p></article>)}</>}
 {tab==="发言人"&&<><p>名字只用于本场会议。使用相同姓名可合并发言人。</p>{d.people.map((who,i)=><form key={who.label} className="mt-speaker" onSubmit={e=>{e.preventDefault();const name=String(new FormData(e.currentTarget).get("name")).trim();if(name)void act("speakers",{names:Object.fromEntries(who.spks.map(id=>[id,name]))},"发言人已更新")}}>
 <div className="mt-row"><input name="name" aria-label={who.label} defaultValue={who.label} required maxLength={50}/><button type="button" onClick={()=>seek(d.paragraphs.find(x=>x.p===i)?.start||0)}>试听</button><button disabled={locked}>保存</button></div>
 <div className="mt-row"><meter value={who.share}/><small>{who.minutes} 分钟 · {Math.round(100*who.share)}%</small></div></form>)}</>}
 </div></>}
 {popup&&<Modal title={popup} close={()=>open("")}><Notice error={error}/>
 {popup==="会议信息"&&<form onSubmit={async e=>{
 e.preventDefault();const f=new FormData(e.currentTarget);const title=String(f.get("title")).trim();
 if(title!==d.title&&!await act("rename",{title}))return;
 const body:Record<string,unknown>={annotation:f.get("annotation"),important:f.has("important"),archive:f.has("archive")};
 if(f.get("tags")!==d.tags.join("，"))body.tags=split(f.get("tags"));
 if(f.has("reset")){body.projects=null;body.category=""}else{
 if(f.get("projects")!==d.projects.join("，"))body.projects=split(f.get("projects"));
 if(f.get("category")!==d.category)body.category=f.get("category");
 }
 await save("info",body)
 }}>
 <label>会议名称<input name="title" required maxLength={60} defaultValue={d.title}/></label>
 <label>项目，用逗号分隔<input name="projects" defaultValue={d.projects.join("，")}/></label>
 <label>会议类型<input name="category" defaultValue={d.category} maxLength={24}/></label>
 <label>标签，用逗号分隔<input name="tags" defaultValue={d.tags.join("，")}/></label>
 <label>备注<textarea name="annotation" maxLength={2000} defaultValue={d.annotation}/></label>
 <div className="mt-wrap"><label><input type="checkbox" name="important" defaultChecked={d.important}/>关键会议</label><label><input type="checkbox" name="archive" defaultChecked={d.archived}/>已归档</label>{(d.projects_manual||d.category_manual)&&<label><input type="checkbox" name="reset"/>恢复自动分类</label>}</div>
 <footer><button type="button" onClick={()=>open("")}>取消</button><button className="mt-primary" disabled={locked}>保存</button></footer></form>}
 {popup==="修改发言"&&draft&&<form onSubmit={async e=>{e.preventDefault();const f=new FormData(e.currentTarget);const label=String(f.get("name")).trim(),text=String(f.get("text")).trim();
 const range={start:draft.start,end:draft.end};
 if(label!==d.people[draft.p].label&&!(await act("reassign",{...range,label})))return;
 if(text!==draft.text)await save("edit",{...range,text});else open("")
 }}>
 <label>此段发言人<input name="name" required defaultValue={d.people[draft.p].label}/></label>
 <label>发言内容<textarea rows={7} name="text" required defaultValue={draft.text}/></label>
 <footer><button type="button" onClick={()=>open("删除这段发言")}>删除此段</button><button disabled={locked} className="mt-primary">保存</button></footer></form>}
 {popup==="导出会议"&&<div className="mt-wrap">{Object.entries({md:"Markdown",docx:"Word",txt:"纯文本",png:"长图"}).map(([format,v])=><button key={format} disabled={locked} onClick={()=>save("export",{format},"已导出")}>{v}</button>)}</div>}
 {popup==="更多操作"&&<div className="mt-wrap">
 {d.title_before&&<button onClick={()=>save("revertTitle")}>改回原名</button>}
 <button disabled={locked} onClick={()=>open("重新转写")}>重新转写</button>
 <button disabled={locked} className="mt-red" onClick={()=>open("删除会议")}>删除会议</button></div>}
 {["删除会议","重新转写","删除这段发言"].includes(popup)&&<><p>{popup==="删除会议"?"将永久删除本机的录音、文字稿和纪要。":popup==="重新转写"?"转写成功后会替换现有文字稿和发言人标注。":"确定从文字稿移除这段发言？原始录音保留。"}</p>
 <footer><button onClick={()=>open("")}>取消</button><button disabled={locked} className="mt-red" onClick={()=>popup==="删除这段发言"?save("edit",{start:draft.start,end:draft.end,text:""}):save(popup==="删除会议"?"delete":"process",{},popup==="删除会议"?"会议已删除":"已加入转写队列")}>确认{popup}</button></footer></>}
 </Modal>}
 </div>
}

