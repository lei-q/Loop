// Closed vocabulary shared by the receiver and the operator console.
// No user identifiers, free text, custom tool names, traces or training samples.
export const labels: Record<string,string> = {
  clarify:"追问反馈",chat:"对话", request:"其他用户输入",correction:"疑似纠正",repeat:"疑似重复纠正",
  phone:"手机任务",pc:"电脑任务",flow:"定时与流程",video:"核验成片",trial:"经营试验",
  tool:"其他工具",skill:"技能读取",computer_task:"提交电脑任务",phone_task:"提交手机任务",
  run_skill:"运行流程",run_sma:"社媒脚本",publish_post:"稿件处理",save_research:"保存研究",
  use_skill:"读取技能",web_search:"联网搜索",fetch_page:"读取网页",
};
export const toolKeys=Object.keys(labels).slice(Object.keys(labels).indexOf("tool"));
export const tasks=["phone","pc","flow"];
const keys=new Set(["chat","clarify","request","correction","repeat","video.verified",
  ...["test","keep","stop","extend"].map(k=>"trial."+k),
  ...tasks.flatMap(k=>["done","failed","stopped"].map(s=>k+"."+s)),
  ...toolKeys.flatMap(k=>["ok","failed"].map(s=>k+"."+s))]);
export type Metric={key:string;count:number;ms:number;cents:number};
export type Batch={schema:1;day:number;version:string;batch:string;rows:Metric[]};
export type Daily=Metric & {day:number;version:string};
const shape=(x:unknown,cols:string):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x)&&Object.keys(x).sort().join(",")===cols;
const int=(n:unknown,max:number):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0&&n<=max;
function period(x:Record<string,unknown>,day:number){
  return int(x.day,day+1)&&x.day>=day-30&&typeof x.version==="string"&&/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(x.version);
}
function metric(x:Record<string,unknown>,max:number) {
  if(typeof x.key!=="string"||!keys.has(x.key)||!int(x.count,max)||!x.count)return false;
  const measured=x.key==="chat"||tasks.includes(x.key.split(".")[0]!);
  return int(x.ms,measured?86400000*x.count:0)&&int(x.cents,measured?1000000*x.count:0);
}
export function validBatch(x:unknown,day:number):x is Batch {
  if(!shape(x,"batch,day,rows,schema,version")||x.schema!==1||!period(x,day)||typeof x.batch!=="string"||
    !/^[a-f0-9]{32}$/.test(x.batch)||!Array.isArray(x.rows)||x.rows.length<1||x.rows.length>keys.size)return false;
  return x.rows.every((r:unknown)=>shape(r,"cents,count,key,ms")&&metric(r,1000000))&&new Set(x.rows.map(r=>r.key)).size===x.rows.length;
}
export function validSummary(x:unknown,day=Math.floor(Date.now()/86400000)):x is Daily[] {
  return Array.isArray(x)&&x.length<=20000&&x.every((r:unknown)=>shape(r,"cents,count,day,key,ms,version")&&period(r,day)&&metric(r,Number.MAX_SAFE_INTEGER));
}
