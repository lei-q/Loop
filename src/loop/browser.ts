import { useEffect, useState } from "react";
import { invoke } from "./transport";
import type { BrowserJob, BrowserSample, BrowserResult } from "../../spaces/sdk";

export type Site = { id:string; global:boolean };
export type Binding = {
  standalone?:boolean; id:string; accountId:string; handle:string; platform:string; valid:boolean;
  identity:string; checkedAt:number;
  health:string; detail:string; intervalMin:number; nextCheck:number;
  alert:string|null; sampleNote:string; lastSample:number|null; samples:BrowserSample[];
};
export type BrowserState = { running?:{global:boolean;cn:boolean}; installed:boolean; sites:Site[]; bindings:Binding[]; jobs:BrowserJob[]; results:BrowserResult[]; proxy:string };
type Action =
  | {op:"list"|"testProxy"|"alerts"}
  | {op:"acknowledge";id:string;alert:string}
  | {op:"schedule";id:string;minutes:number}
  | {op:"check"|"collect";id:string}
  | {op:"recover";task:string}
  | {op:"confirmLink";task:string;url:string}
  | {op:"setProxy";value:string}
  | {op:"close";global:boolean}
  | {op:"open"|"probe"|"watch";platform:string}
  | {op:"add";platform:string;identity:string;handle:string}
  | {op:"bind";account:string;platform:string;identity:string}
  | {op:"separate";id:string;handle:string}
  | {op:"unbind"|"analytics"|"read";id:string}
  | {op:"save";id:string;scope:string;metrics:Record<string,string>}
  | {op:"prepare"|"fill"; task:string}
  | {op:"resolve";task:string;published:boolean};
export const browser = <T=void>(action:Action) => invoke<T>("loop_browser",{action});
export function bindingStatus(b:Binding) {
  if(!b.valid)return "关联失效";
  switch(b.health) {
    case "online": return "已核验";
    case "expired": return "登录过期";
    case "network": return "连接失败";
    case "mismatch": return "账号不符";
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
