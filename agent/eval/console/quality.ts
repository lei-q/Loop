import {tasks,toolKeys,labels,type Daily} from "../../../cloud/src/experience-schema.ts";
import {signal,current,type Store,type Sample} from "./domain";
import {name,path} from "./diagnose";

export const utcDay=()=>Math.floor(Date.now()/86400000);
export function example(day=utcDay()){
  const rows:Daily[]=[];
  for(let i=0;i<14;i++){
    const n=72+((i*13)%43)+i*4;
    const push=(key:string,count:number,ms=0,cents=0)=>rows.push({day:day-13+i,version:i<7?"0.2.31":"0.2.32",key,count,ms,cents});
    push("chat",n,n*(2300+(i%4)*310),n*7);
    push("request",n);push("correction",3+i%4);push("repeat",1);push("clarify",2);
    push("phone.done",n-22);push("phone.failed",5+i%4);push("pc.failed",2);push("pc.done",17+i);
    push("flow.done",16);push("flow.stopped",1);push("video.verified",5+i);
    push("skill.ok",n);push("skill.failed",1);push("web_search.ok",31);push("web_search.failed",4);
    push("phone_task.ok",n);push("phone_task.failed",1);push("trial.keep",2);push("trial.stop",1);
  }
  return rows;
}

export function totals(rows:Daily[],days:number,version:string,today=utcDay()){
  const series=Array.from({length:days},(_,i)=>({day:today-days+1+i,done:0,failed:0,stopped:0}));
  const counts=new Map<string,number>();
  let ms=0,cents=0;
  for(const row of rows){
    const point=series[row.day-today+days-1];
    if(!point||version&&row.version!==version)continue;
    counts.set(row.key,(counts.get(row.key)??0)+row.count);
    if(row.key==="chat"){ms+=row.ms;cents+=row.cents}
    const [key,status]=row.key.split(".");
    if(tasks.includes(key)&&(status==="done"||status==="failed"||status==="stopped"))point[status]+=row.count;
  }
  const n=(key:string)=>counts.get(key)??0;
  const events=(keys:string[])=>keys.reduce((sum,k)=>sum+n(k),0);
  const breakdown=tasks.map(k=>({key:k,name:labels[k],done:n(k+".done"),failed:n(k+".failed"),stopped:n(k+".stopped")}));
  const tools=toolKeys.map(k=>({key:k,name:labels[k],ok:n(k+".ok"),failed:n(k+".failed")})).filter(x=>x.ok+x.failed).sort((a,b)=>b.failed-a.failed);
  const failures=tools.reduce((sum,x)=>sum+x.failed,0);
  const calls=tools.reduce((sum,x)=>sum+x.ok+x.failed,0);
  return {series,breakdown,tools,calls,failures,ms,cents,chat:n("chat"),verified:n("video.verified"),
    done:events(tasks.map(k=>k+".done")),failed:events(tasks.map(k=>k+".failed")),stopped:events(tasks.map(k=>k+".stopped")),
    corrections:n("correction")+n("repeat"),repeat:n("repeat"),clarify:n("clarify"),requests:events(["request","correction","repeat","clarify"]),
    keep:n("trial.keep"),stop:n("trial.stop"),extend:n("trial.extend")};
}

const fixes:Record<string,string>={
  computer_task:"对照提交回执和实际产物。检查任务模型与目录，避免对同一任务重复提交。",
  pc:"检查电脑模型配置、工作目录和交付文件。用缺失文件和正常导出各回放一次。",
  phone:"核对设备在线状态、应用定位与执行回执。拆开测试找不到入口和执行失败。",
  flow:"对照相同流程版本的成功与中止记录，检查触发条件及执行终点。",
  skill:"检查技能目录、启用状态和参考文件路径。对照正常加载、禁用和文件缺失。",
  web_search:"检查联网授权和检索服务是否可用，分别回放有结果、无结果与超时。",
  save_research:"核对来源、账号和目标版本。用跨账号反例检查隔离，用同账号证据验证写入。",
  correction:"对照原话、最近一次纠正和当时上下文。只在多个独立案例都支持时修改通用方法。",
  missing:"核实是否有回复与终态记录，先排除采集不完整。",
};
export function remedy(key:string){
  return fixes[key]??"核对调用参数和权限。保留一条成功对照，加入失败复现与恢复用例，再比较相同口径的报错率。";
}

export function clusters(s:Store){
  const guide=current(s);
  const groups=new Map<string,{key:string;label:string;members:Sample[];count:number;fix:string}>();
  for(const x of s.samples){
    if(x.status==="excluded")continue;
    const failure=path(x).find(t=>t.status==="failed");
    const flagged=signal(x,guide);
    const corrected=x.status==="accepted"&&x.issue!=="判断正确";
    if(!failure&&!corrected&&(!flagged||x.status==="accepted"))continue;
    const label=failure?name(failure.id)+" · 报错":corrected?x.issue:flagged;
    const key=failure?.id??(flagged==="缺少回答"?"missing":"correction");
    const group=groups.get(label)??{key,label,members:[],count:0,fix:remedy(key)};
    group.members.push(x);group.count+=x.count;
    groups.set(label,group);
  }
  return [...groups.values()].sort((a,b)=>b.count-a.count);
}

// These are observational cohorts, not a controlled experiment or an approval.
// Compare rates on the same surfaces. Never treat no observations as zero errors.
export function compareReleases(rows:Daily[],today=utcDay()){
  const scope=rows.filter(x=>x.day<=today&&x.day>today-30);
  const versions=[...new Set(scope.map(x=>x.version))].sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));
  const [to,from]=versions;
  if(!from||!to)return;
  function rates(version:string) {
    const q=totals(scope,30,version,today);
    return [
      ...q.breakdown.map(t=>({name:t.name+"失败",count:t.failed,n:t.done+t.failed+t.stopped})),
      {name:"调用报错",count:q.failures,n:q.calls},
      {name:"用户纠正信号",count:q.corrections,n:q.requests},
    ];
  }
  const prior=rates(from), after=rates(to);
  const changes=prior.map((a,i)=>{
    const b=after[i];
    const delta=a.n>=20&&b.n>=20?100*(b.count/b.n-a.count/a.n):null;
    return {a,b,delta};
  }).filter(x=>x.a.n||x.b.n);
  return {to,from,changes};
}
