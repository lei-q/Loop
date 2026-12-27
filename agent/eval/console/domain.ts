import { xhsDataAdvice, xhsGuide, type XhsGuide, type XhsRoute } from "../../operations/xhs-data";
import {assessments,allowsTraining,type Life,type LifeEvent} from "./life";
export { xhsGuide, type XhsGuide, type XhsRoute };
export const titles = {
  profile:"主页总量", overview:"近期作品", trend:"账号趋势", note:"单篇分析",
  review:"周期复盘", public:"竞品公开数据", refresh:"刷新运营空间", skip:"不加载小红书经验", manual:"其他任务 · 人工判断",
};
export const keys = Object.keys(xhsGuide) as XhsRoute[];
export const issues = ["判断正确","理解偏差","入口选错","数据口径","执行失败","回答质量","缺少上下文","其他"] as const;
export type Route = keyof typeof titles;
export type Input = {
  question:string; previous:string; observed:string; platform:string; version:string;
  // Pseudonymous batch or record reference, never the user's account id.
  source:string; consent:string;
};
export type Label = {
  status:"pending"|"accepted"|"excluded"; expected:Route; issue:typeof issues[number];
  reason:string; answer:string; reviewer:string; train:boolean;
};
export type Sample = Input & Label & { id:number; count:number; created:string; reviewed:string; revision:number;
  correction?:string; incoming?:boolean;flow?:import("../../planner/skill-trace").SkillTrace;
  life?:Life; changes?:LifeEvent[]; labelRevision?:number };
export type Score = { id:number; revision:number; expected:Route; before:Route; after:Route };
export type Round = {
  no:number; time:string; key:XhsRoute; author:string; reason:string; guide:XhsGuide;
  references:number[]; results:Score[]; engine:string; before?:XhsGuide[XhsRoute];
  evidence?: Pick<Sample,"id"|"revision"|"issue"|"reason"|"expected"|"reviewer">[];
};
export type PromptInfo={stage:string;title:string;source:string;when:string};
export type Asset={original?:string;base?:string;stale?:boolean;prompt?:PromptInfo;id:string;kind:"系统提示词"|"Skill"|"平台知识";rev:string;body:string};
export type Revision=Asset & {no:number;base:string;previous:string;before:string;reason:string;author:string;checks:string;at:string;rollback?:number};
export type Intervention={id:number;revision:number;count:number;state:"working"|"retest"|"resolved"|"dismissed";note:string;at:string}
export type Store = { work?:import("./work").Task[]; interventions?:Intervention[]; assets?:Revision[]; releases?:{no:number;release:string;author:string;at:string}[]; samples:Sample[]; rounds:Round[]; next:number; base:XhsGuide; engine:string;
  demoEvidence?:boolean; demoStrategies?:boolean;
  decisions?:{key:string;action:"dismiss"|"restore";by:string;at:string}[];
  versionLog?:{no:number;action:"pause"|"resume";by:string;at:string}[];
  feed?: {enabled:boolean; since:number; seq:number; checked:number; key:string; seen:number; links:Record<string,number>;traceThrough?:number};
  revoked?:string[]; exports?:{time:string;name:string;revision:number;ids:number[];withdrawn:number[]}[] };
export const emptyLabel:Label = {status:"pending",expected:"manual",issue:"判断正确",reason:"",answer:"",reviewer:"",train:false};
export function current(s:Store) { return assessments(s).guide; }
export function mask(text:string) {
  return text.trim().replace(/【关联资料[^]*$/g,"").replace(/\n（附件：[^]*$/g,"")
    .replace(/https?:\/\/[^\s]+/gi,"[链接]").replace(/[\w.+-]+@[\w.-]+\.\w+/g,"[邮箱]")
    .replace(/(?:密码|验证码|口令|token|api[_ -]?key|password)\s*[:：=是]?\s*\S+/gi,"[凭证]")
    .replace(/(?:\+?86[- ]?)?1[3-9]\d[- ]?\d{4}[- ]?\d{4}|\d{8,}[\dXx]?/g,"[号码]")
    .replace(/@[^\s，,。！？]+/g,"[账号]").trim();
}
export function replay(s:Pick<Input,"question"|"previous"|"platform">, guide:XhsGuide) {
  const p=s.platform;
  const advice = xhsDataAdvice({
    messages: [s.previous,s.question].filter(Boolean).map(text=>({role:"user",text})),
    accounts:p ? [{id:"sample",handle:"示例",platform:p}] : [],
    mentions:p ? [{kind:"account",id:"sample",label:"示例"}] : [],
  },guide);
  return {route:advice.route ?? "skip" as const, hint:advice.hint};
}
export function signal(x:Sample, guide:XhsGuide){
  if(x.correction)return "用户纠正";
  if(x.flow?.steps.some(step=>step.status==="failed"))return "疑似失败";
  if(/执行失败|操作失败|没有成功|没能完成|无法完成|超时|未能|出错|报错|找不到入口/.test(x.observed))return "疑似失败";
  const {route}=replay(x,guide);
  if(route==="trend" && /当前|现在|总量|目前|主页/.test(x.observed) && /粉丝|涨粉|增粉|掉粉/.test(x.question+x.previous)
    && !/净增|新增|取关|涨了|下降|减少|缺少|没有|无法|不能|未获得/.test(x.observed))return "可能答偏";
  if(!x.observed)return "缺少回答";
  return "";
}
export function priority(x:Sample,guide:XhsGuide){
  return ({"用户纠正":4,"疑似失败":3,"可能答偏":2,"缺少回答":0} as Record<string,number>)[signal(x,guide)]??1;
}
export function score(s:Store, next:XhsGuide):Score[] {
  const {guide:before,regression}=assessments(s);
  return regression
    .map(x=>({id:x.id, revision:x.revision, expected:x.expected, before:replay(x,before).route, after:replay(x,next).route}));
}
export function stats(results:Score[]) {
  const fixed=results.filter(x=>x.before!==x.expected && x.after===x.expected).length;
  const broken=results.filter(x=>x.before===x.expected && x.after!==x.expected).length;
  const passed=results.filter(x=>x.after===x.expected).length;
  return {fixed,broken,passed,prior:passed-fixed+broken,total:results.length};
}
export function trainable(s:Sample) {
  return s.status==="accepted" && s.train && !!s.consent && !!s.answer && !!s.reviewer && !!s.source && allowsTraining(s);
}
export function group(question:string) {
  return question.normalize("NFKC").toLowerCase().replace(/[\s。？！?!]+$/g,"").trim();
}
export function split(sample:Input) {
  // Keep repetitions of the same question together across imports and exports.
  let n=0;
  for (const ch of group(sample.question)) n=(Math.imul(31,n)+ch.charCodeAt(0))>>>0;
  return n%10===0?"validation":"train";
}
export function parseInput(text:string, defaults:Partial<Input>={}) {
  const rows=text.trim().split(/\r?\n/).filter(line=>line.trim());
  if (!text.trim() || rows.length>500) throw Error("每批可录入 1 至 500 条问题");
  return rows.map((line,i)=>{
    let row;
    try { row=line.trimStart().startsWith("{") ? JSON.parse(line) : {question:line}; }
    catch { throw Error("第 "+(i+1)+" 行 JSON 格式有误"); }
    if(typeof row.question!=="string" || !mask(row.question)) throw Error("第 "+(i+1)+" 行缺少 question");
    const field = (k:keyof Input)=>{
      const raw=row[k] ?? defaults[k] ?? "";
      if(typeof raw!=="string")throw Error("第 "+(i+1)+" 行 "+k+" 必须是文本");
      if(k==="consent" && raw.trim() && !/^[a-z][a-z0-9_-]{1,79}$/i.test(raw.trim()))
        throw Error("授权编号请使用字母开头的匿名代号，只含字母、数字、横线或下划线");
      return k==="consent"?raw.trim():mask(raw);
    };
    return {question:field("question"),previous:field("previous"),observed:field("observed"),
      platform:field("platform"),source:field("source"),version:field("version"),consent:field("consent")};
  });
}
