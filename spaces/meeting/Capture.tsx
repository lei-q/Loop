import {useEffect,useRef,useState} from "react";
import {clock,languages,Modal,Notice,useLoad,type Api,type Action,type Live,type Prefs,type State} from "./common";

type Channel={name:string;index:number};
type Devices={mics:Channel[];loops:Channel[];screens:Channel[];default_mic:number|null;default_loop:number|null};
type Region={x:number;y:number;w:number;h:number};
type Props={api:Api;state:State;act:Action;close:()=>void;error:string;busy:boolean};
export function Settings({api,state,act,close,error,busy}:Props){
 const result=useLoad(()=>api.call<Prefs>("settings"),String(state.runtime.available));
 const p=result.data,r=state.runtime,dl=p?.asr?.download;
 const [cpu,setCpu]=useState(false);
 useEffect(()=>{if(dl&&["downloading","running"].includes(dl.status)){const t=setTimeout(result.retry,1200);return ()=>clearTimeout(t)}},[dl]);
 return <Modal title="会议设置" close={close}>
 <h3>本地语音引擎</h3>
 <p>Python {r.python} · {r.ffmpeg?"FFmpeg 已就绪":"缺少 FFmpeg，录屏及部分视频导入不可用"}</p>
 {!r.available?<><p>安装识别组件和模型约需 8 GB。可先浏览历史会议。</p><label><input type="checkbox" checked={cpu} onChange={e=>setCpu(e.target.checked)}/>只使用 CPU</label>
 <button className="mt-primary" disabled={busy||!!r.stage} onClick={()=>act("install",{cpu})}>{r.stage||"安装会议组件"}</button></>:<>
 <div className="mt-row"><span>{state.models==="ready"?"实时字幕已就绪 · "+state.device:state.models==="loading"?"正在准备实时字幕模型…":"启用实时字幕将按需下载模型"}</span>
 {state.models!=="ready"&&<button disabled={busy||state.models==="loading"} onClick={()=>act("prepare")}>准备模型</button>}</div>
 {p?.asr&&<div className="mt-row"><span>会后精校</span>{p.asr.installed?<select aria-label="会后精校模型" value={p.asr.selected} onChange={async e=>{if(await act("asr",{model:e.target.value}))result.retry()}}><option value="default">按语种选择</option><option value="whisper-large-v3">Whisper large-v3</option></select>:<button disabled={busy||dl?.status==="downloading"} onClick={async()=>{if(await act("asr"))result.retry()}}>{dl?.status==="downloading"?"下载中 "+(dl.total?Math.round(dl.done*100/dl.total)+"%":"…"):"下载 Whisper large-v3 · 3.1 GB"}</button>}</div>}</>}
 <Notice error={r.error||state.error||dl?.error||error||result.error}/>
 {p&&<form onSubmit={async e=>{e.preventDefault();const f=new FormData(e.currentTarget);if(await act("settings",{words:String(f.get("words")).split("\n"),language:f.get("language"),ai_auto:f.has("auto"),ai_proofread:f.has("proof"),ai_translate:f.has("translate")},"会议设置已保存"))close()}}>
 <label>默认语言<select name="language" defaultValue={p.language}>{Object.entries(languages).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <label>识别热词<textarea name="words" rows={3} defaultValue={p.words.join("\n")} placeholder="每行一个人名、产品名或专业术语"/></label>
 <h3>转写后自动处理</h3>
 <p>开启后，文字稿和热词会发给 LOOP 配置的对话模型。原始音视频留在本机。</p>
 <div className="mt-row"><label><input type="checkbox" name="proof" defaultChecked={p.ai_proofread}/>校对文字稿</label><label><input type="checkbox" name="translate" defaultChecked={p.ai_translate}/>外语翻译</label><label><input type="checkbox" name="auto" defaultChecked={p.ai_auto}/>生成纪要</label></div>
 <footer><button type="button" onClick={close}>取消</button><button disabled={busy} className="mt-primary">保存设置</button></footer></form>}
 </Modal>
}

export function Setup({api,state,act,close,error,busy,screen}:{screen:boolean}&Props){
 const result=useLoad(async()=>Promise.all([api.call<Devices>("devices"),api.call<Prefs>("settings")]),"");
 const [mode,change]=useState(screen?"录屏":"线下"),[monitor,select]=useState(0),[region,crop]=useState<Region|null>(null),[picking,pick]=useState(false),[pickError,fail]=useState(""),[lang,setLang]=useState("");
 const d=result.data?.[0],p=result.data?.[1],language=lang||p?.language||"zh";
 const capture=mode==="录屏",online=mode!=="线下",ready=state.models==="ready";
 async function choose(){
   pick(true);fail("");
   try{crop((await api.call<{region:Region|null}>("region","",{screen:monitor})).region)}catch(e){fail(String(e))}finally{pick(false)}
 }
 const channel=(name:string,title:string,list:Channel[],value:number|null)=><label>{title}
 <select name={name} defaultValue={value??list[0]?.index??""}><option value="">不录制</option>{list.map(c=><option key={c.index} value={c.index}>{c.name}</option>)}</select></label>;
 return <Modal title="新建会议" close={close}>
 {d?<form onSubmit={async e=>{
   e.preventDefault();const f=new FormData(e.currentTarget);
   const num=(k:string)=>f.get(k)?Number(f.get(k)):null;
   if(await act("start",{title:f.get("title"),mic:num("mic"),sys:num("sys"),num_speakers:num("count"),screen:capture?monitor:null,region:capture?region:null,language,translate:f.has("translate")}))close()
 }}>
 <div className="mt-seg">{["线下","线上","录屏"].map(m=><button type="button" key={m} aria-pressed={mode===m} onClick={()=>change(m)}>{m}会议</button>)}</div>
 <label>会议名称<input name="title" maxLength={60} placeholder="可选，稍后可改名"/></label>
 {channel("mic","麦克风",d.mics,d.default_mic)}
 {online&&<>{channel("sys","电脑声音",d.loops,d.default_loop)}<p>{d.loops.length?"建议佩戴耳机，避免重复收音。":"未检测到系统音源，只能录制麦克风。"}</p></>}
 {capture&&<><div className="mt-row"><select aria-label="录制屏幕" value={monitor} onChange={e=>{select(+e.target.value);crop(null)}}>{d.screens.map(x=><option key={x.index} value={x.index}>{x.name}</option>)}</select>
 <button type="button" disabled={picking||!d.screens.length} onClick={choose}>框选区域</button>
 {region&&<button type="button" onClick={()=>crop(null)}>{region.w} × {region.h} ×</button>}</div><p>{!d.screens.length?"此系统暂不支持录屏":!state.runtime.ffmpeg?"请先安装 FFmpeg 并加入 PATH":"选区内的通知也会被录制，暂停收音期间仍保留画面。"}</p></>}
 <div className="mt-row"><label>语言<select value={language} onChange={e=>setLang(e.target.value)}>{Object.entries(languages).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <label>参会人数<input name="count" type="number" min={1} max={100} placeholder="自动识别"/></label></div>
 {ready&&["en","ko","ja"].includes(language)&&<label><input name="translate" type="checkbox"/>实时翻译为中文，字幕将发送到 LOOP 对话模型</label>}
 <p>{ready?"实时字幕已就绪 · "+state.device:"模型准备期间可以先录音，结束后再转写。"}</p>
 <Notice error={pickError||error||state.error||""}/>
 <footer><button type="button" onClick={close}>取消</button><button disabled={busy||picking||(capture&&(!d.screens.length||!state.runtime.ffmpeg))} className="mt-primary">{busy?"正在启动…":capture?"开始录屏":"开始录音"}</button></footer>
 </form>:result.error?<Notice {...result}/>:<p>正在检查音频设备…</p>}
 </Modal>
}

export function Recording({r,act,busy,words}:{r:Live;act:Action;busy:boolean;words:string[]}){
 const [flash,setFlash]=useState(""),[follow,track]=useState(true),[bright,highlight]=useState(true);
 const scroll=useRef<HTMLDivElement>(null),field=useRef<HTMLInputElement>(null);
 const speakers=Array.from(new Set(r.finals.map(l=>l.speaker))).slice(-4);
 useEffect(()=>{if(follow&&scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight},[follow,r.finals.length,r.partial?.text]);
 useEffect(()=>{function key(e:KeyboardEvent){if(e.ctrlKey&&!e.repeat){
  if(e.key==="m"){e.preventDefault();void act("mark")}
  if(e.key==="j"){e.preventDefault();field.current?.focus()}
 }}window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key)},[act]);
 const tokens=["决定","风险","截止","负责","明天","下周","月底",...words];
 const re=new RegExp("("+tokens.filter(Boolean).map(w=>w.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("|")+"|[0-9]+(?:[.:][0-9]+)?[%万元天月日时分]?)","g");
 return <div className="mt-live">
 <div className="mt-row"><h2>{r.title}</h2><span className={r.paused?"":"mt-red"}>{r.paused?"已暂停":r.screen?"录屏中":"录音中"} · {clock(r.elapsed)}</span>
 <button disabled={busy} onClick={()=>act("pause",{paused:!r.paused})}>{r.paused?"继续录音":"暂停"}</button><button disabled={busy} className="mt-primary" onClick={()=>act("stop")}>结束会议</button></div>
 <div className="mt-row">{["麦克风","电脑声音"].map((x,i)=><label key={x}>{x}<meter min={0} max={1} value={Math.min(1,Math.sqrt(r.levels[i]||0)*2)}/></label>)}<label><input type="checkbox" checked={bright} onChange={e=>highlight(e.target.checked)}/>重点词</label></div>
 {speakers.map(who=><div className="mt-row" key={who}><small>{who}</small><div className="mt-track">{r.finals.filter(x=>x.speaker===who).map((x,i)=><i key={i} style={{left:x.start/r.elapsed*100+"%",width:(x.end-x.start)/r.elapsed*100+"%"}}/>)}</div></div>)}
 <div className="mt-scroll" ref={scroll} onScroll={e=>{const el=e.currentTarget;track(el.scrollHeight-el.scrollTop-el.clientHeight<56)}}>
 {!r.finals.length&&<p>{r.captions?"等待发言…":"正在保存录音，会议结束后开始转写。"}</p>}
 {[...r.finals,...(r.partial?[r.partial]:[])].map((line,i)=><article key={i} className={line===r.partial?"mt-muted":""}>
 <small>{line.speaker||"识别中"} · {clock(line.start)}</small><p>{bright?line.text.split(re).map((x,j)=>j%2?<mark key={j}>{x}</mark>:x):line.text}</p>{line.zh&&<p>{line.zh}</p>}</article>)}</div>
 {!follow&&<button onClick={()=>track(true)}>↓ 回到最新</button>}
 <form className="mt-row" onSubmit={async e=>{e.preventDefault();if(flash.trim()&&await act("flash",{text:flash},"已记在当前时间点"))setFlash("")}}>
 <button type="button" disabled={busy} onClick={()=>act("mark",{},"已标记前 5 秒")}>☆ 标记重点 · {r.marks.length}</button>
 <input ref={field} placeholder="记录此刻的问题或想法，回车保存" maxLength={500} value={flash} onChange={e=>setFlash(e.target.value)}/><button disabled={!flash.trim()||busy}>记下</button></form>
 </div>
}


