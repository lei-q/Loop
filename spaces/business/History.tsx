import {useEffect, useRef, useState} from "react";
import type {ConversationScreen} from "../sdk";

// Keep a deletion marker, without keeping the contact name or any of the
// messages. Polling must not repopulate a deleted conversation on restart.
export const excludedKey="loop.business.excluded.v1";
export function excludedChats():Set<string>{
  try {
    const keys=JSON.parse(localStorage.getItem(excludedKey)??"[]");
    return new Set(Array.isArray(keys)?keys:[]);
  }catch{return new Set()}
}
export async function exclusionId(id:string){
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(id));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
}

export function RemoveButton({name,disabled,onClick}:{name:string;disabled:boolean;onClick:()=>void}){
  return <button className="remove-chat" aria-label={"删除「"+name+"」的本机记录"} title="删除本机会话记录" disabled={disabled} onClick={onClick}>
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18M9 6V3h6v3M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7"/>
    </svg>
  </button>
}

export function RemoveDialog({screen,source,remove,close}:{
  screen:ConversationScreen;source:string;remove:()=>Promise<void>;close:()=>void;
}){
  const ref=useRef<HTMLDialogElement>(null);
  const [working,setWorking]=useState(false);
  const [error,fail]=useState("");
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return <dialog className="remove-dialog" aria-labelledby="remove-title" ref={ref}
    onCancel={e=>{e.preventDefault();if(!working)close()}}>
    <h2 id="remove-title">删除「{screen.title}」的本机记录？</h2>
    <p>{source}</p>
    <p>将移除这个会话的历史、草稿、跟进日期和回复设置。手机上的聊天记录不受影响。</p>
    <p>Loop 会停止收录这个会话。以后可以在手机上打开它，再选择「重新收录」。</p>
    {error&&<p role="alert">{error}</p>}
    <div className="acts">
      <button autoFocus className="btn gh" disabled={working} onClick={close}>取消</button>
      <button className="btn danger" disabled={working} onClick={async()=>{
        setWorking(true);
        try{await remove();close()}
        catch{fail("删除未完成，请检查本机存储后重试。");setWorking(false)}
      }}>删除记录</button>
    </div>
  </dialog>
}
