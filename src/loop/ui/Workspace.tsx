import { dragFiles } from "./fileDrag";
import { useEffect, useRef, useState } from "react";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { Ctx } from "../LoopApp";
import { dateTimeLabel, loop } from "../api";
import { cycle, phase, type Work } from "../cycle";
import { leaf, mediaKind, type Item } from "../workspace";
import { Sheet } from "./Sheet";
import { Markdown } from "./Markdown";
import { Icon } from "./icons";

export const exportKey=(thread:string)=>"loop.documents."+thread;
function exportsFor(thread:string):Record<string,string[]>{
  try{return JSON.parse(localStorage.getItem(exportKey(thread))||"{}")||{}}catch{return {}}
}
export function moveExports(source:string,target:string){
  localStorage.setItem(exportKey(target),JSON.stringify({...exportsFor(target),...exportsFor(source)}));
  localStorage.removeItem(exportKey(source));
  window.dispatchEvent(new Event("loop-export"));
}
export function rememberExport(thread:string,message:string,path?:string){
  const map=exportsFor(thread);
  map[message]=path?[...new Set([path,...(map[message]||[])])]:map[message]||[];
  localStorage.setItem(exportKey(thread),JSON.stringify(map));
  window.dispatchEvent(new Event("loop-export"));
}
export function useExports(thread:string) {
  const [saved,setSaved]=useState(()=>({thread,map:exportsFor(thread)}));
  useEffect(()=>{
    const update=()=>setSaved({thread,map:exportsFor(thread)});
    update();
    window.addEventListener("loop-export",update);
    return ()=>window.removeEventListener("loop-export",update);
  },[thread]);
  return saved.thread===thread?saved.map:{};
}

function extension(item:Item){return item.name.split(".").pop()?.slice(0,4).toUpperCase()}
function FileIcon({item}:{item:Item}){
  const node=useRef<HTMLSpanElement>(null);
  const [visible,setVisible]=useState(false);
  const media=(item.path||item.work) && mediaKind(item.name);
  useEffect(()=>{
    if(!media || !node.current)return;
    if(!window.IntersectionObserver){setVisible(true);return}
    const observer=new IntersectionObserver(([entry])=>setVisible(entry.isIntersecting));
    observer.observe(node.current);
    return ()=>observer.disconnect();
  },[media]);
  return <span className={"ws-type"+(media?" ws-media":"")} ref={node}>
    {media && visible?<Preview item={item} small/>:extension(item)}
    {media==="video" && <span className="ws-play"><Icon name="play" size={12}/></span>}
  </span>;
}

function Preview({item,small}:{item:Item;small?:boolean}){
  const [src,set]=useState<string|null>("");
  const video=mediaKind(item.name)==="video";
  const work=item.work?.id, index=item.index, path=item.path;
  useEffect(()=>{
    let active=true;
    set("");
    async function load(){
      const source=await loop.workspaceMedia(path,work && index!=null?[work,index]:undefined);
      if(source) return isTauri()?convertFileSrc(source):source;
      return "";
    }
    load().catch(() => {
      if(video) return "";
      return item.work && index!=null?cycle.preview(item.work,index):path?loop.localMediaPreview(path):"";
    }).then(v=>{if(active)set(v||null)}).catch(()=>{if(active)set(null)});
    return ()=>{active=false};
  },[work,index,path,item.work?.files[index??-1],video]);
  if(!src)return small ? extension(item) : <small role="status">{src===null?"无法预览，文件可能已移动或当前设备不支持此格式。":"读取中…"}</small>;
  const style=small?"ws-thumb":"ws-photo";
  return video
    ? <video className={style} aria-label={item.name} preload={small?"metadata":"auto"} playsInline muted={!!small}
        controls={!small} src={src+(small?"#t=0.1":"")} onError={()=>set(null)}/>
    : <img className={style} alt={small?"":item.name} src={src} onError={()=>set(null)}/>;
}

export function Workspace({ctx,files,works,staged,focus,open}:{
  ctx:Ctx;files:Item[];works:Work[];staged:string[];focus:(id:string)=>void;open:(item:Item)=>void;
}){
  const drafts=staged.map((path):Item=>({id:"staged:"+path,origin:"你",path,name:leaf(path),at:0}));
  const group=(title:string,items:Item[])=>items.length>0 && <section className="ws-list">
    <h5>{title} · {items.length}</h5>
    {items.map(i=><button className="ws-file" key={i.id} title={i.name}
      onPointerDown={i.path?dragFiles({paths:[i.path]}):undefined}
      onContextMenu={e=>{if(i.path){e.preventDefault();ctx.files("",{mode:"send",paths:[i.path]})}}}
      onClick={()=>open(i)}>
      <FileIcon item={i}/><span><b>{i.name}</b>{!!i.at && <small>{dateTimeLabel(i.at)}{i.earlier?.length?` · ${i.earlier.length+1} 版`:""}</small>}</span>
    </button>)}
  </section>;
  return <>
    {group("Loop 产出",files.filter(i=>i.origin==="Loop"))}
    {group("待发送",drafts)}
    {group("我的附件",files.filter(i=>i.origin==="你"))}
    {!!works.length && <section className="ws-list"><h5>创作 · {works.length}</h5>{works.map(w=>
      <button className="ws-file" key={w.id} onClick={()=>focus(w.id)}>
        <span className="ws-type">稿</span><span><b>{w.title||w.topic}</b><small>{phase[w.state]} · v{w.revision}</small></span>
      </button>)}</section>}
    {group("创作素材",files.filter(i=>i.origin==="素材"))}
    {!drafts.length&&!works.length&&!files.length&&<div className="ws-empty"><Icon name="folder" size={34}/><div>附件和产出会显示在这里</div></div>}
  </>;
}

function OutputText({thread,path,task}:{thread:string;path:string;task?:string}){
  const [text,setText]=useState<string>();
  const [failed,fail]=useState(false);
  useEffect(()=>{
    let active=true;
    loop.outputText(thread,path,task).then(value=>{if(active)setText(value)})
      .catch(()=>{if(active)fail(true)});
    return ()=>{active=false};
  },[thread,path,task]);
  if(failed)return <p role="alert">无法读取正文，请打开所在位置核对文件。</p>;
  if(text===undefined)return <p role="status">读取中…</p>;
  if(!text)return <p>文件为空</p>;
  return /\.md$/i.test(path)?<Markdown text={text}/>:<div style={{whiteSpace:"pre-wrap"}}>{text}</div>;
}

export function WorkspacePreview({ctx,thread,file,staged,attach,jump,doc,close}:{
  thread:string;
  ctx:Ctx;file:Item;staged:string[];attach:(path:string)=>void;jump:(item:Item)=>void;
  doc:(text:string,message?:string)=>React.ReactNode;close:()=>void;
}){
  const [version,change]=useState(0);
  const versions=[file,...file.earlier??[]];
  const item=versions[version];
  const media=mediaKind(item.name);
  const path=item.path;
  return <Sheet width={media?820:680} icon={<Icon name="file" size={18}/>} title={item.name}
    sub={item.origin==="Loop"?"Loop 产出":item.origin==="你"?"我的附件":"创作素材"} onClose={close}
    foot={<>{(item.work||item.message||item.task)&&<button className="btn sm" onClick={()=>jump(item)}>{item.work?"查看创作":item.task?"定位任务":"定位消息"}</button>}
      <span className="sp"/>{path&&<>
        <button className="btn sm" onClick={()=>{close();ctx.files("",{mode:"send",paths:[path]})}}>发送到设备</button>
        <button className="btn sm" onClick={()=>revealItemInDir(path).catch(()=>ctx.toast("找不到原文件",true))}>打开所在位置</button>
        {!staged.includes(path)&&<button className="btn sm pri" onClick={()=>attach(path)}>再次附上</button>}</>}</>}>
    <div className="ws-preview reply-prose">
      {versions.length>1 && <select aria-label="文档版本" value={version} onChange={e=>change(Number(e.target.value))}>
        {versions.map((v,n)=><option key={v.id} value={n}>{n===0?"最新版":"第 "+(versions.length-n)+" 版"} · {dateTimeLabel(v.at)}</option>)}
      </select>}
      {item.text?<><Markdown text={item.text}/>{doc(item.text,item.message)}</>:
        (item.work||path)&&media?<Preview key={item.id} item={item}/>:
        path && item.origin==="Loop" && /\.(md|txt)$/i.test(path) ? <OutputText thread={thread} path={path} task={item.task}/>:
        <p>{path || (item.work?"在创作稿中核对素材":"这条历史消息仅保留了附件名称。")}</p>}
    </div>
  </Sheet>;
}
