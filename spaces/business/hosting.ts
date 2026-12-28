import {useSyncExternalStore} from "react";
import type {ConversationScreen as Screen, ReplyDirection, SpaceProps} from "../sdk";
import {conversationId, contextFor, handoffReason, hasNewReply, overlap, validCapture, type Capture} from "./live";

type Bridge=NonNullable<SpaceProps["conversation"]>;
type Assistant=NonNullable<SpaceProps["assistant"]>;
type Status={
  id:string; screen:Screen; limit:number; sent:number; phase:string; active:boolean;
  at:number; lastReply?:string; pending?:{text:string;before:Screen};
};
let status:Status|undefined;
const subscribers=new Set<()=>void>();
const subscribe=(cb:()=>void)=>{subscribers.add(cb);return ()=>{subscribers.delete(cb)}};
const snapshot=()=>status;
export const useHosting=()=>useSyncExternalStore(subscribe,snapshot);
function notify(value?:Status){
  status=value;
  subscribers.forEach(cb=>cb());
}
let session:{token:string;bridge:Bridge}|undefined;
export function stopHosting(reason="托管已停止，后续由你回复。"){
  const h=session;
  if(!h||!status)return;
  session=undefined;
  notify({...status,active:false,phase:reason});
  void h.bridge.stopHosting(h.token).catch(()=>{});
}
export function forgetHosting(){
  stopHosting();
  notify();
}
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));

// One application-lifetime monitor. Only the native host owns permission to send.
// The token is never stored on disk. Every await must tolerate a stop/new session.
export function monitor(bridge:Bridge,assistant:Assistant,token:string,limit:number,initial:Capture,
  direction:ReplyDirection,capture:(screen:Screen)=>void){
  const h={token,bridge};
  session=h;
  const id=conversationId(initial.screen);
  const waiting="正在监测 · 等待对方新消息";
  const replies=new Set<string>();
  let last=initial;
  notify({id,screen:last.screen,limit,sent:0,phase:waiting,active:true,at:Date.now()});
  const check=()=>{if(session!==h)throw Error("已停止")};
  const patch=(part:Partial<Status>)=>{check();notify({...status!,...part})};
  async function read(){
    check();
    const screen=await bridge.read(initial.screen.phoneId);
    check();
    if(!screen||!validCapture(screen)||conversationId(screen)!==id)throw Error("手机已离开这个会话");
    return screen;
  }
  function remember(screen:Screen){
    const at=Date.now();
    if(JSON.stringify(last.screen)!==JSON.stringify(screen)){
      last={screen,at,context:contextFor(last,screen)};
      capture(screen);
    }
    patch({screen:last.screen,at});
  }
  async function run(){
    let anchor=initial.screen;
    let pending:Screen|undefined;
    while(session===h){
      if(!pending)await sleep(1400);
      const screen=pending??await read();
      pending=undefined;
      const shared=overlap(anchor.lines,screen.lines);
      if(!shared)throw Error("无法核对消息顺序，请检查手机会话");
      const incoming=screen.lines.slice(shared);
      remember(screen);
      if(!screen.empty)throw Error("手机中有草稿，已保留原文");
      if(!incoming.length)continue;
      if(incoming.some(l=>l.side!=="other"))throw Error("本人已回复或消息来源不明");
      const reason=handoffReason(incoming);
      if(reason)throw Error(reason);
      patch({phase:"收到新消息 · 正在按目标回复"});
      const lines=last.context??screen.lines;
      let timer:number|undefined;
      const timeout=new Promise<never>((_,reject)=>{timer=window.setTimeout(()=>reject(Error("模型响应超时")),45000)});
      const answer=await Promise.race([assistant.draftReply({...screen,lines},undefined,true,direction),timeout])
        .catch(e=>{throw Error("模型暂时无法回复 · "+String(e))}).finally(()=>clearTimeout(timer));
      check();
      // Several bubbles can arrive during inference. Recompute before touching the editor.
      const latest=await read();
      if(!latest.empty||JSON.stringify(latest.lines)!==JSON.stringify(screen.lines)){
        pending=latest;continue;
      }
      const text=answer.text.trim();
      if(!text||text.includes("交给本人")||/^[{[]|[\r\n]/.test(text)||text.length>500)throw Error("这条消息需要你处理");
      const blocked=handoffReason([{side:"me",text}]);
      if(blocked)throw Error(blocked);
      if(replies.has(text)||lines.some(l=>l.side==="me"&&l.text.trim()===text))throw Error("模型回复重复");
      patch({phase:"正在发送",pending:{text,before:latest}});
      const result=await bridge.write(latest,text,true,undefined,token);
      check();
      if(result!=="tapped")throw Error("未确认写入，请检查手机");
      patch({phase:"正在核对发送结果"});
      const deadline=Date.now()+12000;
      do{
        await sleep(550);
        const after=await read();
        if(!after.empty||!hasNewReply(latest,after,text))continue;
        remember(after);
        const sent=status!.sent+1;
        replies.add(text);
        patch({phase:waiting,sent,lastReply:text,pending:undefined});
        if(limit&&sent>=limit){stopHosting("已完成 "+limit+" 轮托管，现已交还给你。");return}
        anchor={...latest,lines:[...latest.lines,{side:"me",text}]};
        pending=after;
        break;
      }while(Date.now()<deadline);
      if(!pending)throw Error("发送结果未知，未重发");
    }
  }
  void run().catch(e=>{if(session===h)stopHosting((e instanceof Error?e.message:String(e))+"，托管已停止。")});
}
