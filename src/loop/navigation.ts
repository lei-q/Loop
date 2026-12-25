import { useLayoutEffect, useRef, useState } from "react";
import type { Nav } from "./LoopApp";
import { views, type View } from "./operations";

type Position = { path:string; left:number; top:number; anchor?:string; offset?:number };
type Visit = {
  nav:Nav; label:string; state:Map<string,unknown>; positions:Position[];
  focus?:string; selected?:string; key:number;
  row?:string; neighbor?:string;
};
let sequence=0;
const section=(n:Nav)=>n.page==="space" ? "space."+n.id : n.page;
function visit(nav:Nav):Visit {
  return {nav,state:new Map(),positions:[],label:"",key:++sequence};
}
function path(el:Element, root:Element) {
  const parts:string[]=[];
  while(el!==root && el.parentElement) {
    if(el.id) { parts.unshift("#"+CSS.escape(el.id)); break; }
    parts.unshift(el.tagName+":nth-child("+(Array.from(el.parentElement.children).indexOf(el)+1)+")");
    el=el.parentElement;
  }
  return parts.join(" > ");
}
function capture(v:Visit, label:string) {
  const root=document.querySelector(".main");
  if(!root) return;
  v.label=label;
  v.positions=[];
  const active=document.activeElement;
  v.focus=active && root.contains(active) ? path(active,root):undefined;
  const anchor=active?.closest<HTMLElement>("[data-row],article[id],.account-work[id]");
  const rows=Array.from(root.querySelectorAll<HTMLElement>("[data-row]"));
  const index=anchor?rows.indexOf(anchor):-1;
  v.row=anchor?.dataset.row;
  v.neighbor=index>=0?(rows[index+1]??rows[index-1])?.dataset.row:undefined;
  for(const el of [root,...root.querySelectorAll("*")]) {
    if(!el.scrollTop && !el.scrollLeft) continue;
    const row=anchor && el.contains(anchor) ? anchor : null;
    v.positions.push({path:path(el,root),left:el.scrollLeft,top:el.scrollTop,
      anchor:row?.dataset.row || row?.id, offset:row ? row.getBoundingClientRect().top-el.getBoundingClientRect().top:undefined});
  }
}
function restore(v:Visit, returning:boolean) {
  const root=document.querySelector(".main");
  if(!root)return;
  let timer=0;
  const apply=()=>{
    if(!returning) {
      const id=v.nav.focus;
      if(!id || v.nav.page==="browser" || id.startsWith("post:"))return true;
      const target=id.startsWith("desktop-row-")
        ? root.querySelector<HTMLElement>('[data-row="'+CSS.escape(id.slice("desktop-row-".length))+'"]')
        : root.querySelector<HTMLElement>("#"+CSS.escape(id));
      if(!target)return false;
      for(let el=target.parentElement;el;el=el.parentElement)if(el instanceof HTMLDetailsElement)el.open=true;
      // A whole Today list can be taller than the single-column viewport.
      const list = v.nav.page === "today" && (id === "participate" || id === "progress");
      target.scrollIntoView({block:list ? "start" : "center"});
      target.focus({preventScroll:true});
      return true;
    }
    let ready=true;
    for(const p of v.positions){
      const el=p.path?root.querySelector(p.path):root;
      if(!el){ready=false;continue}
      const row=p.anchor && el.querySelector<HTMLElement>('[data-row="'+CSS.escape(p.anchor)+'"],#'+CSS.escape(p.anchor));
      el.scrollLeft=p.left;
      el.scrollTop=row && p.offset!=null ? el.scrollTop+row.getBoundingClientRect().top-el.getBoundingClientRect().top-p.offset : p.top;
      if(!row && el.scrollTop+1<p.top)ready=false;
    }
    if(v.row && !root.querySelector('[data-row="'+CSS.escape(v.row)+'"]')){
      const next=v.neighbor&&root.querySelector<HTMLElement>('[data-row="'+CSS.escape(v.neighbor)+'"]');
      if(!next)return false;
      next.scrollIntoView({block:"nearest"});
      next.focus({preventScroll:true});
      return true;
    }
    if(v.focus){
      const target=root.querySelector<HTMLElement>(v.focus);
      if(!target)ready=false;
      else if(ready)target.focus({preventScroll:true});
    }
    return ready;
  };
  if(apply())return;
  const watcher=new MutationObserver(()=>{if(apply())stop()});
  const events=["wheel","pointerdown","keydown"];
  function stop(){
    watcher.disconnect(); window.clearTimeout(timer);
    events.forEach(e=>window.removeEventListener(e,stop,true));
  }
  watcher.observe(root,{subtree:true,childList:true});
  events.forEach(e=>window.addEventListener(e,stop,true));
  timer=window.setTimeout(stop,4000);
  return stop;
}

export function useNavigation() {
  const [current,show]=useState(()=>visit({page:"today"}));
  const history=useRef<Visit[]>([]);
  const recent=useRef(new Map<string,Visit>());
  const returning=useRef(false);
  const back=history.current[history.current.length-1];
  const open=(target:Nav, label:string, mode:"link"|"rail"|"back"|"reset"="link")=>{
    const prev=current;
    capture(prev,label);
    // Never put the incoming manuscript on the navigation stack. The editor owns it now.
    const visible=document.querySelector<HTMLElement>(".main [data-active-id]")?.dataset.activeId;
    const saved={...prev,nav:{...prev.nav,id:visible??prev.nav.id,chatDraft:undefined}};
    if(prev.nav.page!=="first" && !document.querySelector("[data-missing-target]")) recent.current.set(section(prev.nav),saved);
    let next:Visit|undefined;
    if(mode==="back")next=history.current.pop();
    else if(mode==="rail"){
      next=recent.current.get(section(target));
      history.current=[];
    }else if(mode==="reset"){
      history.current=[];
      recent.current.clear();
    }else if(prev.nav.page!=="first" && (section(prev.nav)!==section(target) ||
      (saved.nav.id!==target.id && prev.nav.page==="acct" && !!target.id) ||
      (target.reviewResult && !prev.nav.reviewResult) || target.task || target.focus==="account-goal")){
      history.current=[...history.current.slice(-14),saved];
    }
    returning.current=!!next;
    const result=next ?? visit(target);
    show(result);
    return result.nav;
  };
  useLayoutEffect(()=>restore(current,returning.current),[current]);
  return {current,back,open};
}
export const isManagement=(page:Nav["page"]):page is View=>Object.prototype.hasOwnProperty.call(views,page);
