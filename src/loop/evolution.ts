import {invoke} from "./transport";

export type Fact = {
  id:string; at:number; account:string; handle:string; platform:string; kind:string; source:string;
  text:string; quote?:string; draft?:string; finalText?:string; dropReason?:string;
  run?:string; thread?:string;
};
export type Reading = {title:string;likes:number|null;saves:number|null;comments:number|null;read_at?:number;readAt?:number};
export type Sample = {at:number; followers:number|null; posts:Reading[]};
export const verdicts={test:"开始试验",extend:"继续尝试",keep:"保留",stop:"停止"};
export type Decision={id:string; trial:string;title:string;hypothesis:string;note:string;verdict:keyof typeof verdicts;at:number};
export type ResearchEntry = {
  id:string; topic:string; previous?:string; trial?:string; at:number; observedAt:number;
  reviewAt:number; status:"hypothesis"|"stale"|"corrected"|"withdrawn"|"superseded";
  question:string; finding:string; scope:string; counter:string; next:string; sources:string[];
  origin:string; goal?:string; sameGoal?:boolean; sourceLabels?:string[];
};
export type Evolution={facts:Fact[];snapshots:Sample[];events:Decision[];research?:ResearchEntry[];analyses?:{at:number;summary:string}[];
  job?:{due:number;running:boolean;error?:string}};
export const correctResearch=(accountId:string,previous:string,text:string|null)=>
  invoke<string>("loop_correct_research",{accountId,previous,text});
export const historyOf=(accountId:string)=>invoke<Evolution>("loop_evolution",{accountId});
export const record=(accountId:string,entry:Partial<Decision>&{previous?:string})=>
  invoke<string>("loop_experiment",{accountId,entry});

export const dimensions = ["身份", "性格", "说话方式", "审美", "在意什么", "擅长", "和观众", "底线"] as const;

export function dimension(f:Fact){
  const tag=dimensions.findIndex(name=>f.text.startsWith("【"+name+"】"));
  if(tag>=0)return tag;
  if(f.kind==="example")return f.dropReason?7:2;
  if(f.kind==="audience")return 6;
  const match=classify(f.text);
  return match>=0?match:f.kind==="rule"?7:5;
}
function classify(t:string){
  return [/身份|职业|背景|住在/,/性格|内向|外向|温柔/,/回复|语气|表达|说话|表情/,/封面|审美|色彩|画面|风格/,/目标|价值|合作|重视/,/擅长|选题|作品|栏目|教程/,/观众|读者|粉丝/].findIndex(re=>re.test(t));
}
export function coverage(facts:Fact[]) {
  return Math.round(100*new Set(facts.map(dimension)).size/dimensions.length);
}

export function readings(samples:Sample[],title:string){
  const seen=new Map<number,Reading>();
  for(const s of samples){
    const found=s.posts.filter(p=>title.trim() && p.title.trim()===title.trim());
    if(found.length!==1)continue;
    const p=found[0];
    seen.set(p.read_at??p.readAt??s.at,p);
  }
  return Array.from(seen,([at,post])=>({at,post})).sort((a,b)=>a.at-b.at);
}

export function suggestion(facts:Fact[]){
  const edited=facts.filter(f=>f.kind==="example" && !f.text.startsWith("（文案）") && f.draft && f.finalText && f.draft!==f.finalText);
  if(edited.length<3)return;
  const removed=edited.filter(f=>/[！!]/.test(f.draft!) && !/[！!]/.test(f.finalText!)).length;
  if(removed/edited.length>=0.7)return {n:edited.length,removed,text:"【说话方式】回评论时少用感叹号，语气自然。"};
}
