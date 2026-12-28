import { useEffect, useState } from "react";
import { invoke } from "./transport";
import type { BrowserJob, BrowserSample, BrowserResult } from "../../spaces/sdk";

export type Site = { id:string; global:boolean };
export type Binding = {
  profile?:number; standalone?:boolean; id:string; accountId:string; handle:string; platform:string; valid:boolean;
  identity:string; checkedAt:number;
  health:string; detail:string; intervalMin:number; nextCheck:number;
  alert:string|null; sampleNote:string; lastSample:number|null; samples:BrowserSample[];
};
export type WebWork = {
  id:string; account:string; binding:string; platform:string; handle:string; goal:string;
  state:"queued"|"running"|"waiting"|"held"|"paused"|"done"|"stopped"|"failed";
  revision:number; updated:number; created:number; activeMs:number; cost:number; reason:string;
  summary:string; thread?:string; lastStep?:string; stepCount:number;
};
export type WebControl = "view"|"pause"|"hold"|"resume"|"stop";
export type BrowserState = { work?:WebWork[]; publishRoutes?:Record<string,{channel:"phone"|"browser"|null;reason:string;binding:string|null}>; running?:{global:boolean;cn:boolean}; installed:boolean; sites:Site[]; bindings:Binding[]; jobs:BrowserJob[]; results:BrowserResult[]; proxy:string };
type Action =
  | {op:"list"|"testProxy"|"alerts"}
  | {op:"research";goal:string;urls:string[];overseas:boolean}
  | {op:"workStart";request:{account:string;goal:string;purpose:"overview"|"analytics"|"research";channel:"browser"}}
  | {op:"workSteps";id:string}
  | {op:"workControl";id:string;revision:number;control:WebControl}
  | {op:"acknowledge";id:string;alert:string}
  | {op:"schedule";id:string;minutes:number}
  | {op:"check"|"collect";id:string}
  | {op:"recover";task:string}
  | {op:"confirmLink";task:string;url:string}
  | {op:"setProxy";value:string}
  | {op:"close";global:boolean}
  | {op:"open"|"probe"|"watch";profile:number;platform:string}
  | {op:"add";profile:number;platform:string;identity:string;handle:string}
  | {op:"bind";profile:number;account:string;platform:string;identity:string}
  | {op:"associate";id:string;account:string}
  | {op:"correctXhsIdentity";id:string;previous:string;identity:string}
  | {op:"separate";id:string;handle:string}
  | {op:"unbind"|"analytics"|"read";id:string}
  | {op:"save";id:string;scope:string;metrics:Record<string,string>}
  | {op:"prepare"|"fill"; task:string}
  | {op:"resolve";task:string;published:boolean};
export const browser = <T=void>(action:Action) => invoke<T>("loop_browser",{action});
export const isVerified = (b:Binding) => b.valid && b.health==="online";
const followerKey = /^(粉丝|粉丝数|粉丝总数|总粉丝|Followers|Subscribers)$/i;
/** Keep each source separate. Rounded platform labels may be shown as-is,
 * but only exact cumulative counts can be plotted. Samples are newest first. */
export function webFollowers(binding?:Binding,now=Date.now()) {
  const trend=Array<number|null>(7).fill(null);
  let latest:{value:string;at:number}|undefined;
  for(const sample of binding?.samples??[]){
    const value=Object.entries(sample.metrics).find(([k,v])=>followerKey.test(k)&&/\d/.test(v))?.[1]?.trim();
    if(!value||sample.at>now)continue;
    latest??={value,at:sample.at};
    const i=6-Math.floor((now-sample.at)/86400000);
    if(i<0||trend[i]!=null||!/^([0-9]+|[0-9]{1,3}(,[0-9]{3})+)$/.test(value))continue;
    const n=Number(value.replace(/,/g,""));
    if(Number.isSafeInteger(n))trend[i]=n;
  }
  return latest&&{...latest,trend};
}
export function sampleMetrics(sample?: BrowserSample) {
  const weight=(key:string)=>followerKey.test(key)?0:key==="关注"?2:1;
  return Object.entries(sample?.metrics??{}).sort(([a],[b])=>weight(a)-weight(b));
}
export function browserTime(at:number) {
  return at?new Date(at).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false}):"";
}
export function bindingStatus(b:Binding) {
  if(!b.valid)return "关联失效";
  switch(b.health) {
    case "online": return "已核验";
    case "expired": return "登录过期";
    case "network": return "连接失败";
    case "mismatch": return "网页待核对";
    default: return "待核验";
  }
}
export function useBrowser(tick:number,enabled=true,visit?:number) {
  const [data,setData]=useState<BrowserState>();
  const [error,setError]=useState("");
  useEffect(()=>{
    if(!enabled)return;
    let live=true;
    browser<BrowserState>({op:"list"}).then(result=>{
      if(live){setData(result);setError("")}
    }).catch(e=>{if(live){setData(undefined);setError(String(e))}});
    return ()=>{live=false};
  },[tick,enabled,visit]);
  return {data:enabled?data:undefined,error};
}
