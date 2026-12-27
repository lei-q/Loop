import type {Step} from "../../planner/skill-trace";
import {assessments} from "./life";
import {current,group,keys,replay,score,stats,titles,type Sample,type Store,type XhsRoute} from "./domain";

export const kindNames={policy:"内置规则",selected:"手选技能",skill:"读取技能",file:"技能资料",flow:"手机流程",script:"插件脚本",tool:"工具",delegate:"委派"};
const names:Record<string,string>={
  "decision-making":"自主决策与收尾",
  "social-operations":"运营方法","skill-coordination":"技能协作","get_account":"查询账号",
  "phone_task":"登记手机任务","get_phone":"查询设备","phone_screen":"查看屏幕","set_title":"设置标题",
  "load_capabilities":"补充工具和说明","review":"复盘","conversation.general.xhs-copy":"小红书文案","unknown":"未记录名称",
  "web_search":"搜索网页",
};
export function name(id:string){
  const route=keys.find(k=>"xhs.data."+k===id);
  return route?"小红书 · "+titles[route]:Object.hasOwn(names,id)?names[id]:id;
}
export function path(x:Sample){return x.flow?.steps.filter(t=>!["set_title","PureShowWidget"].includes(t.id))??[]}
export function recorded(x:Sample){
  if(!x.flow)return;
  const hit=path(x).find(t=>!t.agent&&t.kind==="policy"&&t.id.startsWith("xhs.data."));
  return keys.find(k=>"xhs.data."+k===hit?.id)??(x.flow.partial?undefined:"skip");
}
export function diagnose(x:Sample){
  const bad=path(x).find(t=>t.status==="failed");
  const actual=recorded(x);
  if(bad)return "先排查「"+name(bad.id)+"」返回的错误。后续调用可能已恢复，需结合回答核对。";
  if(x.status!=="accepted"||x.issue==="判断正确")return "";
  if(x.expected!=="manual"&&actual!==undefined){
    if(actual!==x.expected)return "优先排查入口选择。当时提供的建议是「"+titles[actual]+"」，人工期望「"+titles[x.expected]+"」。";
    return "入口建议与期望一致。先核对工具是否取得所需数据，再看回答有没有用对。";
  }
  if(!x.flow||x.flow.partial)return "缺少完整调用记录，不能确认具体环节。";
  return "已记录人工纠正，尚不能判断是哪项技能造成。";
}
export function components(s:Store){
  const buckets=new Map<string,{step:Step;cases:Sample[];correct:number;wrong:number;failed:number}>();
  for(const x of s.samples){
    if(x.status==="excluded")continue;
    const unique=new Map<string,Step>();
    for(const step of path(x)){
      const key=[step.kind,step.id,step.rev,step.agent].join("|");
      if(unique.get(key)?.status!=="failed")unique.set(key,step);
    }
    for(const [key,step] of unique){
      const b=buckets.get(key)??{step,cases:[],correct:0,wrong:0,failed:0};
      b.cases.push(x);
      if(step.status==="failed")b.failed++;
      if(x.status==="accepted")x.issue==="判断正确"?b.correct++:b.wrong++;
      buckets.set(key,b);
    }
  }
  return [...buckets.values()].sort((a,b)=>b.failed-a.failed||b.wrong-a.wrong||b.cases.length-a.cases.length);
}

// Fixed boundary cases never supply candidate phrases or count as human reviews.
const checks=[
  ["小红书现在有多少粉丝","profile"],["小红书近7天粉丝净增多少","trend"],
  ["小红书这篇笔记阅读量涨跌如何","note"],["做一份小红书这几天的运营复盘","review"],
  ["小红书竞品最近粉丝涨没涨","public"],["更新运营空间的小红书粉丝数据","refresh"],
  ["小红书怎么涨粉","skip"],["看看小红书近期作品的阅读量","overview"],
] as const;
// Only curated, non-identifying expressions can enter an automatic patch.
// Require independent corrections, then replay on *all* labels, plus controls.
const phrases={
  trend:["增减","涨没涨","是涨是跌","一直在减少","比前天","比上次","多了几个","掉没掉","这几天","较上次","和上次比","连续下降","涨跌","涨了没","有没有涨"],
  profile:["目前总数","当前总数","一共多少粉","总共有多少粉"],
  overview:["最近几篇","近期作品","最近发的几篇"],
  note:["刚发的那篇","第一篇笔记","这支视频","这则笔记"],
  review:["运营总结","一周总结","月度总结"],
};
export function proposals(s:Store){
  const {guide:base,evaluate,blocked}=assessments(s);
  return (Object.keys(phrases) as (keyof typeof phrases)[]).flatMap(key=>{
    const examples=evaluate.filter(x=>x.issue!=="判断正确"&&x.expected===key
      && !path(x).some(t=>t.status==="failed") && x.issue!=="执行失败"
      && replay(x,base).route!==key
      && (recorded(x)===undefined||recorded(x)===replay(x,base).route));
    const suggestions=phrases[key].filter(p=>examples.some(x=>x.question.includes(p))&&!keys.some(k=>base[k].phrases.includes(p)));
    if(!suggestions.length||base[key].phrases.length+suggestions.length>30)return [];
    const next=structuredClone(base);
    next[key].phrases.push(...suggestions);
    const improved=examples.filter(x=>replay(x,next).route===key);
    if(new Set(improved.map(x=>group(x.question))).size<2)return [];
    const results=score(s,next);
    const counts=stats(results);
    const controls=evaluate.filter(x=>x.issue==="判断正确"&&x.expected==="manual"
      && replay(x,base).route!==replay(x,next).route);
    const masked=results.filter(r=>r.before!==r.after&&r.after!==r.expected);
    const failed=checks.filter(([question,expected])=>replay({question,previous:"",platform:""},next).route!==expected);
    return [{key:key as XhsRoute,suggestions,improved,counts,controls,masked,failed,checked:checks.length,
      reason:"将含「"+suggestions.join("、")+"」的相关数据查询优先交给「"+titles[key]+"」，依据 "+improved.length+" 条纠正。",
      entry:next[key],blocked:!!(controls.length||masked.length||counts.broken||failed.length||blocked.length)}];
  });
}

// A correction can suggest a source for replay. Never mark it as reviewed or
// eligible for training until the operator actually accepts this group.
export function candidates(s:Store){
  const derived=new Set<number>();
  const guide=current(s);
  const samples=s.samples.map((x):Sample=>{
    if(!x.correction||!x.incoming||x.status!=="pending"||x.life||x.train||x.count!==1||
        (x.platform&&x.platform!=="xhs")||x.flow?.partial||path(x).some(t=>t.status==="failed"))return x;
    const hint=x.correction.replace(/^(?:不对|错了|我问的是|我说的是|我要的是|应该是)[，,。\s]*/,"");
    if(hint.length<3||/不[是要]|别|不要|不用|而非|取消|停止|换个/.test(hint))return x;
    const expected=replay({question:hint,previous:"",platform:"xhs"},guide).route;
    if(expected==="skip"||expected==="public"||expected==="refresh"||expected===replay(x,guide).route)return x;
    derived.add(x.id);
    return {...x,issue:"入口选错",status:"accepted",expected,train:false};
  });
  const work={...s,samples};
  return proposals(work).map(p=>{
    const inferred=p.improved.filter(x=>derived.has(x.id));
    const signature=[p.key,...p.suggestions,...p.improved.map(x=>x.id+"."+x.revision).sort()].join("|");
    const dismissed=s.decisions?.filter(d=>d.key===signature).at(-1)?.action==="dismiss";
    return {...p,inferred,signature,dismissed};
  });
}
