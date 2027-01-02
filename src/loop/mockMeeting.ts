import type { Detail,Live,Prefs,Row } from "../../spaces/meeting/common";

const people=[{label:"小林",share:.62,minutes:9,spks:["0"]},{label:"小陈",share:.38,minutes:6,spks:["1"]}];
const paragraphs=[
 {p:0,start:0,end:90,text:"这周走访了三家门店，顾客最关心的是到店后能不能直接取货。"},
 {p:1,start:95,end:285,text:"我来整理试点门店的备货清单，周四之前给大家。"},
 {p:0,start:307,end:433,text:"那就先在滨江和湖西两家店试运行，月底再看等待时间。"},
 {p:1,start:450,end:565,text:"高峰期能不能安排单独的取货台，还需要门店确认。"},
 {p:0,start:580,end:825,text:"把到店到取货的时间记下来，和试点前一周对比。"},
 {p:1,start:829,end:900,text:"周五和两家店再对一次细节。"},
].map((x,i)=>({...x,first:i,last:i,orig:x.text,zh:""}));
const data={
 headline:"两家门店先试行到店自提，月底核对等待时间",
 summary:"滨江和湖西两家店下周开始试点。用**到店至取货的时长**衡量效果，并与试点前一周对比。",
 decisions:[{text:"在滨江、湖西两家店试点到店自提",start_sec:307},{text:"按周比较顾客平均等待时间",start_sec:580}],
 todos:[{task:"整理两家门店的备货清单",owner:"小陈",due:"周四",start_sec:95},{task:"与两家门店核对试点安排",owner:"小陈",due:"周五",start_sec:829}],
 topics:[],issues:[{text:"高峰期能否设置独立取货台？",start_sec:450}],
 diagram:{root:"到店自提",branches:[{label:"试点",kind:"list",items:["滨江","湖西"]},{label:"进度",kind:"chain",items:["备货","试运行","复盘"]}]},
};
const list:Row[]=["到店自提试点方案评审","夏季橱窗设计沟通","会员服务周会","门店走访复盘","渠道联席会"].map((title,i)=>({
 id:"demo"+i,title,created:new Date(Date.now()-i*42100000).toISOString(),duration:900,people:2,category:["评审","设计","例会","复盘","例会"][i],status:"done",projects:[i===1?"橱窗陈列":"门店体验"],tags:["零售"],important:!i,archived:i===4,favorite:i===2,annotation:"",category_manual:false,projects_manual:false,screen:false,participants:["小林","小陈"]
}));
function detail(r:Row):Detail{return {...r,people:structuredClone(people),paragraphs:structuredClone(paragraphs),marks:[],live:"",error:"",plain:paragraphs.map(x=>x.text).join("\n"),markdown:"# "+r.title+"\n"+data.summary,chapters:[{start:0,label:"走访反馈"},{start:307,label:"试点安排"},{start:580,label:"效果评估"}],segments:paragraphs.map(x=>[x.p,x.start,x.end]),vmap:[],chat:[],media:{audio:null,video:null},language:"zh",minutes:{data:structuredClone(data),model:"演示数据"},minutes_revision:"1",minutes_stale:false,analysis_stale:false,task_state:data.todos.map((_,i)=>({key:String(i),done:false}))}}
const docs=new Map(list.map(r=>[r.id,detail(r)]));
let live:Live|null=null,started=0;
const prefs:Prefs={language:"zh",words:[],ai_auto:false,ai_proofread:false,ai_translate:false};
export function mockMeeting({op,mid,body:b}:{op:string;mid:string;body:Record<string,any>}){
 const row=list.find(r=>r.id===mid),d=docs.get(mid);
 switch(op){
 case "brief":case "state":
   if(live&&!live.paused)live.elapsed=(Date.now()-started)/1000;
   return structuredClone({recording:live,models:"ready",runtime:{available:true,python:"演示",ffmpeg:true},revision:1,device:"演示",ai:{}});
 case "settings":return Object.assign(prefs,b);
 case "devices":return {mics:[{index:1,name:"演示麦克风"}],loops:[{index:2,name:"演示系统声音"}],screens:[{index:0,name:"演示屏幕"}]};
 case "list":return structuredClone(list.filter(x=>!b.q||[x.title,...x.tags,...x.projects,...x.participants,docs.get(x.id)?.plain].join(" ").includes(b.q)));
 case "detail":return structuredClone(d);
 case "start":{
   if(b.mic==null&&b.sys==null)throw Error("至少选择一个声音来源");
   started=Date.now();live={id:String(started),title:b.title||"演示会议",screen:b.screen!=null,paused:false,elapsed:0,marks:[],levels:[.28,.16],captions:true,finals:[{start:0,end:1,text:"演示字幕，不会采集真实声音。",speaker:"说话人1"}]};return {id:live.id}
 }
 case "pause":if(live){live.paused=b.paused;started=Date.now()-live.elapsed*1000}return true;
 case "flash":case "mark":live?.marks.push(b as any);return true;
 case "stop":{
   if(!live)throw Error("当前没有录音");
   const r={...list[0],title:live.title,id:live.id};list.unshift(r);docs.set(r.id,detail(r));live=null;return {id:r.id}
 }
 case "favorite":if(row&&d)row.favorite=d.favorite=b.on;return true;
 case "rename":if(row&&d)row.title=d.title=b.title;return true;
 case "info":if(row&&d){const values={...b,archived:b.archive};Object.assign(row,values);Object.assign(d,values)}return true;
 case "task":if(d?.task_state)d.task_state[+b.key].done=b.done;return true;
 case "edit":if(d)d.paragraphs.find(l=>l.start===b.start)!.text=b.text;return true;
 case "marks":if(d){if(b.action==="add")d.marks.push({id:String(Date.now()),text:b.text||"重点原话",start:b.start,end:b.end,status:"on",kind:b.kind||"手动"});else d.marks=d.marks.filter(m=>m.id!==b.id)}return true;
 case "delete":if(row)list.splice(list.indexOf(row),1);docs.delete(mid);return true;
 case "chat":d?.chat.push({q:b.question,a:"演示回答 · 试点安排在 05:07 确认。"});return true;
 case "clear":if(d)d.chat=[];return true;
 case "review":return {rows:list.map(r=>({mid:r.id,id:r.id,at:307,text:data.decisions[0].text,label:"决定",source:r.title,kind:"decisions",status:"待复盘",date:r.created})),statuses:{decisions:["待复盘","已验证"]}};
 case "terms":return [{word:"门店",count:4,starts:[0,95,450,829]}];
 case "versions":return [];
 case "saveMinutes":if(d)d.minutes={data:b.data};return true;
 default:throw Error("请在桌面版使用此功能")
 }
}
