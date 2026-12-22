import {Fragment,useLayoutEffect,useRef} from "react";
import {DAYS,WK,type Contact} from "./data";
import type {Sent} from "./common";

export function Phone({c,sent,time,marks,input,typing,manual,edit,send,toggle}:{
 c:Contact;sent?:Sent[string];time:string;marks:string[];input:string;typing:boolean;manual:boolean;
 edit:(v:string)=>void;send:()=>void;toggle:()=>void;
}){
 const messages=useRef<HTMLDivElement>(null),box=useRef<HTMLTextAreaElement>(null);
 useLayoutEffect(()=>{
   const ms=messages.current!;
   if(marks.length){
     const target=ms.querySelector<HTMLElement>('[data-mid="'+marks[0]+'"]');
     if(target)ms.scrollTo({top:target.offsetTop-ms.clientHeight/2+target.offsetHeight/2,behavior:"smooth"});
   }
 },[marks]);
 useLayoutEffect(()=>{const ms=messages.current!;ms.scrollTo({top:ms.scrollHeight,behavior:"instant"})},[c,sent]);
 useLayoutEffect(()=>{if(box.current)box.current.scrollTop=box.current.scrollHeight},[input]);
 return <>
 <div className={"ph"+(typing?" typing":"")}><div className="wx">
 <div className="sb"><span>{time}</span><span>5G ▮▮▮ 82%</span></div>
 <div className="hd"><span className="bk">‹</span>{c.full} · {c.org}<span>···</span></div>
 <div ref={messages} className="ms">{c.msgs.map((m,i)=>{
   const prev=c.msgs[i-1],me=m.f==="me";
   return <Fragment key={m.id}>{(!prev||prev.d!==m.d||prev.old!==m.old)&&<div className="tsep">{m.old??((m.d===8?"":DAYS[m.d??8]+" "+WK[m.d??8]+" ")+(m.t??""))}</div>}
   {m.f==="sys"?<div className="tsep">{m.x}</div>:<div data-mid={m.id} className={"m"+(me?" me":"")+(marks.includes(m.id)?" hl":"")}>
    <span className="a" style={{background:me?"#6b5a43":"linear-gradient(135deg,"+c.col.join(",")+")"}}>{me?"王":c.name[0]}</span>
    {m.file?<div className="b file"><i>PDF</i><div>{m.file}<br/>2.4 MB</div></div>:m.img?<div className="b"><div className="picture">[图片] {m.img}</div></div>:<div className="b">{m.x}</div>}
   </div>}</Fragment>
 })}
 {sent&&<><div className="tsep">{sent.t}</div><div className="m me new"><span className="a" style={{background:"#6b5a43"}}>王</span><div className="b">{sent.x}</div></div></>}
 </div>
 <div className="ip"><span className="ic"/><textarea key={String(manual)} ref={box} autoFocus={manual} aria-label="手机输入框" rows={1} className="bx" value={input} readOnly={!manual} onChange={e=>edit(e.target.value)}/><button className={"sd"+(input?" on":"")} disabled={!input.trim()||typing||!!sent} onClick={send}>发送</button></div>
 </div></div>
 <div className="pbot"><span className="pd"/>{manual?"你在操作 · Loop 已暂停":"Loop 在看这段对话"}<button className="btn sm" disabled={typing} onClick={toggle}>{manual?"交还给 Loop":"接管"}</button></div></>
}
