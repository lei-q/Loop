import { dragFiles } from "./fileDrag";
import { useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { Ctx } from "../LoopApp";
import { dateTimeLabel, loop, type MessageView } from "../api";
import { cycle, phase, type Work } from "../cycle";
import { workspace, leaf, type Item } from "../workspace";
import { Sheet } from "./Sheet";
import { Markdown } from "./Markdown";

export const exportKey=(thread:string)=>"loop.documents."+thread;
function exportsFor(thread:string):Record<string,string[]>{
  try{return JSON.parse(localStorage.getItem(exportKey(thread))||"{}")||{}}catch{return {}}
}
export function rememberExport(thread:string,message:string,path?:string){
  const map=exportsFor(thread);
  map[message]=path?[...new Set([path,...(map[message]||[])])]:map[message]||[];
  localStorage.setItem(exportKey(thread),JSON.stringify(map));
  window.dispatchEvent(new Event("loop-export"));
}

function FileIcon({item}:{item:Item}){
  const node=useRef<HTMLSpanElement>(null);
  const [visible,setVisible]=useState(false);
  const image=!!(item.path||item.work) && /\.(png|jpe?g|webp|gif|bmp)$/i.test(item.name);
  useEffect(()=>{
    if(!image || !node.current || !window.IntersectionObserver)return;
    const observer=new IntersectionObserver(([entry])=>setVisible(entry.isIntersecting));
    observer.observe(node.current);
    return ()=>observer.disconnect();
  },[image]);
  return <span className="ws-type" ref={node}>{image && visible?<Preview item={item} small/>:extension(item)}</span>
}
function extension(item:Item){return item.name.split(".").pop()?.slice(0,4).toUpperCase()}
function Preview({item,small}:{item:Item;small?:boolean}){
  const [src,set]=useState("");
  useEffect(()=>{
    let active=true;
    set("");
    const req=item.work && item.index!=null?cycle.preview(item.work,item.index):item.path?loop.localMediaPreview(item.path):null;
    req?.then(v=>{if(active)set(v||"-")}).catch(()=>{if(active)set("-")});
    return ()=>{active=false};
  },[item.id,item.work?.files[item.index??-1],item.path]);
  if(small)return src && src!=="-" ? <img className="ws-thumb" alt="" src={src}/> : extension(item);
  return src && src!=="-" ? <img className="ws-photo" alt={item.name} src={src}/> : <small>{src?"预览不可用，请核对原文件":"读取中…"}</small>;
}
export function Workspace({ctx,thread,messages,works,staged,attach,focus,doc,close}:{
  ctx:Ctx;thread:string;messages:MessageView[];works:Work[];staged:string[];
  attach:(path:string)=>void;focus:(id:string)=>void;doc:(text:string,message?:string)=>React.ReactNode;close:()=>void;
}){
  const [saved,setSaved]=useState(()=>exportsFor(thread));
  const [selected,select]=useState("");
  useEffect(()=>{
    const update=()=>setSaved(exportsFor(thread));
    window.addEventListener("loop-export",update);
    return ()=>window.removeEventListener("loop-export",update);
  },[thread]);
  const files=workspace(messages,works,saved);
  const drafts=staged.map((path):Item=>({id:"staged:"+path,origin:"你",path,name:leaf(path),at:0}));
  const item=[...drafts,...files].find(i=>i.id===selected);
  const jump=(i:Pick<Item,"work"|"message">)=>{
    select("");
    if(i.work) focus(i.work.id);
    else document.getElementById("msg-"+i.message)?.scrollIntoView({block:"center"});
    if(window.innerWidth<1090)close();
  };
  return <>
    {!!(files.length || works.length || drafts.length) && <small className="dim">共 {files.length + works.length + drafts.length} 项</small>}
    {!!drafts.length && <div className="ws-list"><h5>待发送 · {drafts.length}</h5>{drafts.map(i=>
      <button key={i.id} className="ws-file" title={i.name} onPointerDown={i.path?dragFiles({paths:[i.path]}):undefined} onContextMenu={e=>{if(i.path){e.preventDefault();ctx.files("",{mode:"send",paths:[i.path]})}}} onClick={()=>select(i.id)}>
        <FileIcon item={i}/><span><b>{i.name}</b></span>
      </button>)}</div>}
    {!!works.length && <div className="ws-list"><h5>创作 · {works.length}</h5>{works.map(w=>
      <button className="ws-file" key={w.id} onClick={()=>jump({work:w})}>
        <span className="ws-type">稿</span><span><b>{w.title||w.topic}</b><small>{phase[w.state]} · v{w.revision}</small></span>
      </button>)}</div>}
    {!drafts.length&&!works.length&&!files.length&&<div className="ws-empty"><svg width="44" height="39" viewBox="0 0 44 39" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M3 30V8q0-3 3-3h10l5 5h16q3 0 3 3v4M3 31l5-14h34l-5 16H5q-2 0-2-2Z"/></svg><div>附件和生成的文档会在这里</div></div>}
    {(["你","Loop","素材"] as const).map(origin=>{
      const group=files.filter(i=>i.origin===origin);
      if(!group.length)return null;
      return <div className="ws-list" key={origin}><h5>{origin==="你"?"我的附件":origin==="Loop"?"Loop 产出":"创作素材"} · {group.length}</h5>
        {group.map(i=><button className="ws-file" key={i.id} title={i.name} onPointerDown={i.path?dragFiles({paths:[i.path]}):undefined} onContextMenu={e=>{if(i.path){e.preventDefault();ctx.files("",{mode:"send",paths:[i.path]})}}} onClick={()=>select(i.id)}>
          <FileIcon item={i}/>
          <span><b>{i.name}</b><small>{dateTimeLabel(i.at)}</small></span>
        </button>)}</div>
    })}
    {item&&<Sheet width={630} icon="▤" title={item.name} sub={item.origin} onClose={()=>select("")}
      foot={<>{(item.work||item.message)&&<button className="btn sm" onClick={()=>jump(item)}>{item.work?"查看创作":"定位消息"}</button>}
        <span className="sp"/>{item.path&&<><button className="btn sm" onClick={()=>{select("");ctx.files("",{mode:"send",paths:[item.path!]})}}>发送到设备</button><button className="btn sm" onClick={()=>revealItemInDir(item.path!).catch(()=>ctx.toast("找不到原文件",true))}>打开所在位置</button>
          {!staged.includes(item.path)&&<button className="btn sm pri" onClick={()=>{attach(item.path!);select("");if(window.innerWidth<1090)close()}}>再次附上</button>}</>}</>}>
      <div className="ws-preview">
        {item.text?<><Markdown text={item.text} names={[]}/>{doc(item.text,item.message)}</>:
          (item.work||item.path)&&/\.(png|jpe?g|webp|gif|bmp)$/i.test(item.name)?<Preview key={item.id} item={item}/>:
          <p>{item.path || (item.work?"在创作稿中核对素材":"这条历史消息仅保留了附件名称。")}</p>}
      </div>
    </Sheet>}
  </>
}
