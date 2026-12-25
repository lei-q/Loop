import type {Sample,Store,Route} from "./domain";

export const classes={principle:"基础原则",platform:"平台知识",strategy:"运营策略",preference:"用户偏好"};
export const states={active:"生效中",future:"未生效",expired:"已到期",retired:"已替代",mistake:"原判断有误",exception:"仅此一次",conflict:"待裁决",paused:"已停用"};
export type Life={
  kind:keyof typeof classes; topic:string; platform:string; segment:string; stage:string;
  from:string; until:string; state:"active"|"retired"|"mistake"|"exception"|"paused";
  evaluate:boolean; training:boolean; replaces:number[];
};
export type LifeEvent={at:string;by:string;why:string;before:Life;after:Life;revision:number;prior?:{answer:string;expected:Route;reason:string}};
export function today(d=new Date()){
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
}
export function policy(x:Sample):Life{
  return x.life??{kind:x.expected==="manual"?"strategy":"platform",topic:"",platform:x.platform||(x.expected!=="manual"&&x.expected!=="skip"?"xhs":""),segment:"",stage:"",
    from:"",until:"",state:"active",evaluate:true,training:true,replaces:[]};
}
export function status(p:Life,day=today()):keyof typeof states{
  if(p.state!=="active")return p.state;
  if(p.from&&day<p.from)return "future";
  if(p.until&&day>=p.until)return "expired";
  return "active";
}
export const scoped=(p:Life)=>!!(p.stage||p.segment||p.kind==="preference");
export const globalScope=(p:Life)=>!scoped(p)&&(!p.platform||p.platform==="xhs");
const norm=(s:string)=>s.normalize("NFKC").trim().toLowerCase().replace(/[\s。？！?!]+$/g,"");
export function topic(x:Sample){
  const p=policy(x);
  return p.topic?"t:"+norm(p.topic):"q:"+JSON.stringify([norm(x.question),norm(x.previous)]);
}
export function sameScope(a:Life,b:Life){return a.platform===b.platform&&a.segment===b.segment&&a.stage===b.stage}
function overlaps(a:Life,b:Life){
  return (["platform","segment","stage"] as const).every(k=>!a[k]||!b[k]||a[k]===b[k]);
}
function disagree(a:Sample,b:Sample){
  return (a.expected!=="manual"&&b.expected!=="manual"&&a.expected!==b.expected)
    ||!!(a.answer&&b.answer&&norm(a.answer)!==norm(b.answer));
}
export function assessments(s:Store,day=today()){
  const accepted=s.samples.filter(x=>x.status==="accepted");
  const active=accepted.filter(x=>status(policy(x),day)==="active");
  const conflicts=new Map<number,Sample[]>(), buckets=new Map<string,Sample[]>();
  for(const x of active){
    const p=policy(x);
    const q="q:"+JSON.stringify([norm(x.question),norm(x.previous)]);
    const seen=new Set<Sample>();
    for(const key of new Set([q,topic(x)])){
      const bucket=buckets.get(key)??[];
      for(const y of bucket){
        if(seen.has(y)||!overlaps(p,policy(y))||!disagree(x,y))continue;
        seen.add(y);
        for(const [a,b] of [[x,y],[y,x]]){
          const list=conflicts.get(a.id)??[];list.push(b);conflicts.set(a.id,list);
        }
      }
      bucket.push(x);buckets.set(key,bucket);
    }
  }
  const usable=active.filter(x=>!conflicts.has(x.id));
  const disputed=active.filter(x=>conflicts.has(x.id));
  const blocked=disputed.filter(x=>x.expected!=="manual"&&policy(x).evaluate&&globalScope(policy(x)));
  const blockedTraining=disputed.filter(x=>x.train&&x.consent&&allowsTraining(x,day));
  const evaluate=usable.filter(x=>policy(x).evaluate&&globalScope(policy(x)));
  const regression=evaluate.filter(x=>x.expected!=="manual");
  const eligible=new Map(regression.map(x=>[x.id,x]));
  // Replay whole entries in order. A later edit based on invalidated text cannot
  // silently reintroduce those phrases, even if its own evidence is still fresh.
  const guide={...s.base},skipped:number[]=[],effective:number[]=[];
  const paused=new Set<number>();
  for(const e of s.versionLog??[])if(e.action==="pause")paused.add(e.no);else paused.delete(e.no);
  for(const r of s.rounds){
    if(paused.has(r.no)){skipped.push(r.no);continue}
    const before=r.before??s.rounds[r.no-2]?.guide[r.key]??s.base[r.key];
    if(JSON.stringify(guide[r.key])!==JSON.stringify(before)||!r.references.every(id=>{
      const x=eligible.get(id),e=r.evidence?.find(v=>v.id===id)??r.results.find(v=>v.id===id);
      return x&&e&&x.expected===e.expected&&e.revision===(x.labelRevision??x.revision);
    })){skipped.push(r.no);continue}
    guide[r.key]=r.guide[r.key];effective.push(r.no);
  }
  const state=(x:Sample):keyof typeof states=>conflicts.has(x.id)?"conflict":status(policy(x),day);
  return {accepted,active,usable,evaluate,regression,guide,skipped,effective,paused,conflicts,blocked,blockedTraining,state};
}
export function reusable(x:Sample){
  // A reviewed occurrence must not absorb a later conversation under a different policy.
  return x.status==="pending"&&!x.life&&!x.reviewed&&!x.correction;
}
export function allowsTraining(x:Sample,day=today()){
  const p=policy(x);
  return status(p,day)==="active"&&p.training&&!scoped(p);
}
