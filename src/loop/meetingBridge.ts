import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import type { SpaceProps } from "../../spaces/sdk";
import { invoke } from "./transport";

export const meetingBridge: NonNullable<SpaceProps["meeting"]> = {
  async call<T>(op:string,mid="",body={}){
    const result=await invoke<T>("meeting_call",{op,mid,body});
    if(["start","pause","stop"].includes(op)) window.dispatchEvent(new Event("loop-meeting-change"));
    return result;
  },
  media: path => path.startsWith("blob:") ? path : convertFileSrc(path),
};

type Active={id:string;title:string;elapsed:number;paused:boolean};
export async function activeMeeting(){
  const state=await meetingBridge.call<{recording:Active|null}|null>("brief");
  return state?.recording??null;
}

export function useActiveMeeting(){
  const [current,set]=useState<Active|null>(null);
  useEffect(()=>{
    let disposed=false, version=0, timer=0;
    async function check(){
      const key=++version;
      clearTimeout(timer);
      try{
        const active=await activeMeeting();
        if(disposed||key!==version)return;
        set(active);
        if(active)timer=window.setTimeout(check,900);
      }catch{
        if(!disposed&&key===version)set(null);
      }
    }
    void check();
    window.addEventListener("loop-meeting-change",check);
    return ()=>{disposed=true;clearTimeout(timer);window.removeEventListener("loop-meeting-change",check)};
  },[]);
  return current;
}
