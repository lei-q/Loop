import { useEffect,useRef,useState,type ReactNode } from "react";
import type { SpaceProps } from "../sdk";

export type Api=NonNullable<SpaceProps["meeting"]>;
export type Body=Record<string,unknown>;
export type Action=(op:string, body?:Body, success?:string)=>Promise<boolean>;
export type Row={id:string;title:string;created:string;status:string;duration:number|null;people:number;category:string;tags:string[];participants:string[];projects:string[];important:boolean;annotation:string;favorite:boolean;archived:boolean;stage?:string;category_manual:boolean;projects_manual:boolean;screen:boolean};
export type Mark={id:string;kind:string;status:string;text:string;start:number;end:number};
export type Speech={speaker:string;text:string;zh?:string;start:number;end:number};
export type Live={id:string;title:string;elapsed:number;paused:boolean;screen:boolean;levels:number[];marks:Mark[];captions:boolean;finals:Speech[];partial?:Speech};
export type State={models:string;device?:string;error?:string;revision:number;recording:Live|null;runtime:{stage:string;error:string;available:boolean;restart:boolean;ffmpeg:boolean;python:string};ai:Record<string,{status:string;stage:string;error:string;task:string}>};
export type Prefs={language:string;words:string[];ai_auto:boolean;ai_proofread:boolean;ai_translate:boolean;asr?:{selected:string;installed:boolean;download:{status:string;done:number;total:number;error:string}}};
export type Item={text?:string;task?:string;title?:string;summary?:string;owner?:string;due?:string;important?:boolean;start_sec:number};
export type Finding={title:string;insight:string;impact:string;verify:string;evidence:{name:string;text:string;start:number}[]};
export type Minutes={headline:string;summary:string;topics:Item[];todos:Item[];decisions:Item[];issues:Item[];diagram?:{root:string;branches:{label:string;kind:string;items:string[]}[]};findings?:Finding[]};
export type Detail=Omit<Row,"people"> & {error:string;minutes?:{data:Minutes;model?:string;incomplete?:string};minutes_revision:string;minutes_stale:boolean;analysis_stale:boolean;task_state?:{key:string;done:boolean}[];media:{audio:string|null;video:string|null};people:{label:string;spks:string[];share:number;minutes:number}[];paragraphs:{start:number;end:number;p:number;text:string;orig:string;zh:string;first:number;last:number}[];marks:Mark[];chat:{q:string;a:string}[];vmap:number[][];chapters:{start:number;label:string}[];segments:number[][];plain:string;markdown:string;live:string;language:string;proofread?:unknown;correction_examples?:number;title_before?:string};
export const clock=(t:number)=>[Math.floor(t/3600),Math.floor(t/60)%60,Math.floor(t)%60].slice(t>=3600?0:1).map(n=>String(n).padStart(2,"0")).join(":");
export const day=(r:Row)=>r.created.slice(0,10);
export const languages:Record<string,string>={zh:"中文",mixed:"中英混合",en:"英语",yue:"粤语",ja:"日语",ko:"韩语"};
export function Modal({title,close,children}:{title:string;close:()=>void;children:ReactNode}){
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const el=ref.current!;el.showModal();return ()=>el.close()},[]);
 return <dialog ref={ref} className="mt-dialog" aria-label={title} onCancel={e=>{e.preventDefault();close()}} onClick={e=>{if(e.target===e.currentTarget)close()}}><div>
 <header><h2>{title}</h2><button onClick={close} aria-label="关闭">×</button></header>{children}</div></dialog>
}
export function useLoad<T>(request:()=>Promise<T>,key:string){
 const [data,set]=useState<T>(), [error,fail]=useState(""),[rev,retry]=useState(0);
 useEffect(()=>{let live=true;fail("");request().then(x=>{if(live)set(x)},e=>{if(live)fail(String(e))});return ()=>{live=false}},[key,rev]);
 return {data,error,retry:()=>retry(v=>v+1)}
}
export function Notice({error,retry}:{error:string;retry?:()=>void}){return error?<div className="mt-error" role="alert">{error}{retry&&<button onClick={retry}>重试</button>}</div>:null}
export function Text({value,q=""}:{value:string;q?:string}){
 const needle=q.trim().toLowerCase();
 if(!needle)return <>{value}</>;
 const result:ReactNode[]=[];let cursor=0;
 const lower=value.toLowerCase();
 for(let i=lower.indexOf(needle);i>=0;i=lower.indexOf(needle,cursor)){
   result.push(value.slice(cursor,i),<mark key={i}>{value.slice(i,i+needle.length)}</mark>);cursor=i+needle.length;
 }
 return <>{result}{value.slice(cursor)}</>
}
export function Time({at,seek}:{at:number;seek:(t:number)=>void}){
 return Number.isFinite(at)?<button className="mt-time" title="定位原声" onClick={()=>seek(at)}>{clock(at)}</button>:null
}

