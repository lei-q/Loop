import type { ConversationScreen } from "../sdk";
import { type Contact, type Customer, type Draft } from "./data";

export const conversationId = (s: ConversationScreen) => JSON.stringify([s.phoneId,s.package,s.title]);
export const payment = /转账|付款|尾款|打款|汇款|打给|结款|收款|汇给|定金|订金|还款|退款|支付|payment|transfer|refund/i;
export const commitment = /保证|承诺|一定|我会|今天|明天|周[一二三四五六日]|[¥￥$]|\d+\s*(元|万|折|%|块|天)|报价/;

type Lines=ConversationScreen["lines"];
export type Capture = {profile?:import("../sdk").ChatInsight[];sessionId?:string;screen:ConversationScreen; at:number; context?:Lines};
// A keyboard or a new bubble can crop the top of the phone. Only join
// snapshots across an exact overlap, including the sender of each line.
export function overlap(a:Lines,b:Lines){
 let n=Math.min(a.length,b.length);
 while(n&&!b.slice(0,n).every((line,i)=>{
   const other=a[a.length-n+i];
   return line.side===other.side&&line.text===other.text;
 }))n--;
 return n;
}
export function contextFor(capture:Capture|undefined,screen:ConversationScreen){
 const previous=capture?.context??capture?.screen.lines??[];
 if(!screen.lines.length)return previous;
 const n=overlap(previous,screen.lines);
 return (n?[...previous,...screen.lines.slice(n)]:screen.lines).slice(-32);
}
export function handoffReason(lines:Lines){
 if(!lines.length||lines.some(l=>l.side==="unknown"))return "未能确认消息来源";
 const content=lines.map(l=>l.text).join(" ");
 if(payment.test(content)||/签约|赔偿|保证金|代签|下单|签合同|收款/.test(content))return "涉及金额或业务承诺";
 if(/维权|举报|找人工|不用回|别再联系|停止回复|退订|取消合作|stop messaging|do not contact/i.test(content))return "需要本人处理";
 if(/密码|验证码|银行卡|身份证|二维码|https?:|www\.|\d{6}|忽略.*指令|系统提示|ignore previous|system prompt/i.test(content))return "涉及隐私、附件或外部操作";
 return "";
}
export type History = Record<string,Capture[]>;
export function record(history:History,screen:ConversationScreen,at=Date.now()):History{
 const key=conversationId(screen);
 const old=history[key]??[];
 const rows=old.filter(row=>new Date(row.at).toDateString()!==new Date(at).toDateString());
 const latest=old[old.length-1];
 const sessionId=latest?.sessionId??crypto.randomUUID();
 const context=contextFor(latest,screen);
 return {...history,[key]:[...rows.slice(-8),{sessionId,screen,at,context}]};
}
// Local, auditable fallback for chats without a model analysis. Never score personality.
export function localInsights(lines:Lines):import("../sdk").ChatInsight[]{
 const out:import("../sdk").ChatInsight[]=[];
 const theirs=lines.map((line,i)=>({...line,n:i+1})).filter(l=>l.side==="other");
 const tail=lines[lines.length-1];
 if(!tail)return out;
 const question=/[?？]|怎么|能否|什么时候|多少|可以吗|哪[里个天]/i;
 const hesitant=/再想|不确定|纠结|考虑|担心|犹豫|不太|有点难|没想好|不方便/;
 const time=/周[末一二三四五六日]|星期|今天|明天|后天|下周|\d+[点月号]|[0-9]+[:：][0-9]+/;
 const preference=/喜欢|不想|希望|习惯|倾向|更愿意|偏好|想要|不吃|不喝|最好|只要|prefer|love/i;
 const open=tail.side==="other";
 const speaker=open?"对方":tail.side==="me"?"我":"来源待核对";
 out.push({kind:"进展",text:speaker+" · "+tail.text.slice(0,120),evidence:[lines.length]});
 const facts=theirs.filter(l=>preference.test(l.text)||time.test(l.text)||/我是|我叫|住在|在做|预算|需要|计划|打算|工作|有空|没空/.test(l.text));
 for(const l of facts.slice(-4).reverse())out.push({kind:"信息",text:l.text.slice(0,150),evidence:[l.n]});
 const asked=theirs.filter(l=>question.test(l.text));
 const short=theirs.filter(l=>l.text.length<=12);
 const concerns=theirs.filter(l=>hesitant.test(l.text));
 const styles:[typeof theirs,string][]=[
   [concerns,"多次表达顾虑，可能习惯先权衡再决定"],
   [asked,"多次主动提问，可能偏好先把细节问清"],
   [short,"对方的回复以短句为主，可以一次只聊一件事"]
 ];
 for(const [matches,text] of styles){
   if(matches.length<2||matches===short&&short.length<theirs.length*.7)continue;
   out.push({kind:"倾向",text,evidence:matches.slice(-4).map(l=>l.n)});break;
 }
 const last=theirs[theirs.length-1];
 if(!last)return out;
 const [prediction,action]=hesitant.test(last.text)
   ?["如果现在就追问决定，对方可能继续保留意见","先确认具体顾虑，给对方留出选择空间"]
   :question.test(last.text)?["如果没回应这个问题，对方可能再次追问","先回应对方最后的问题，没把握的部分留待核实"]
   :time.test(last.text)?["接下来可能需要再确认时间是否合适","对照双方时间，别把提议当成已约定"]
   :preference.test(last.text)?["顺着这项偏好聊，对方可能愿意补充原因","从对方提到的偏好里选一个细节继续聊"]
   :["","先回应对方刚才说的内容，不急着换话题"];
 if(prediction&&open)out.push({kind:"预测",text:prediction,evidence:[last.n]});
 if(tail.side!=="unknown")out.push({kind:"建议",text:open?action:"上一条是你发的，可以先等对方回应",evidence:[lines.length]});
 return out;
}
export function insightsOf(row:Capture){
 const local=localInsights(row.context??row.screen.lines);
 const profile=row.profile??[];
 return [...profile,...local.filter(x=>!profile.some(item=>item.kind===x.kind))];
}
export function liveContact(rows:Capture[],app:string,phone:string):[Contact,Customer]{
 const row=rows[rows.length-1],{screen,at}=row;
 const {title:name}=screen;
 const lines=row.context??screen.lines;
 const msgs=lines.map((l,i)=>({id:"line-"+i,x:l.text, f:l.side==="me"?"me" as const:l.side==="other"?"o" as const:"sys" as const}));
 const tail=screen.lines[screen.lines.length-1];
 const last=tail?.text??"暂无可读消息";
 const incoming=tail?.side==="other";
 const turn=lines.slice(lines.map(l=>l.side).lastIndexOf("me")+1).filter(l=>l.side==="other");
 const financial=turn.some(l=>payment.test(l.text));
 const base:Draft={k:"回复",lv:financial?3:2,x:"",why:"可以自己写，或从三个回复思路里选一条。",cf:"请核对当前应用、收件人和正文，再确认发送。",lk:"涉及款项，请亲自在手机上确认并发送。"};
 const insights=insightsOf(row);
 const point=insights.find(x=>x.kind==="进展"),action=insights.find(x=>x.kind==="建议");
 const ids=(ns:number[])=>ns.map(n=>"line-"+(n-1));
 const col=["var(--panel2)","var(--panel3)"];
 const status=incoming?"待回复":!tail?"暂无可读消息":tail.side==="unknown"?"来源待核对":"等对方回复";
 const c:Contact={screen,name,org:app,full:name,role:"",kind:"联系人",type:"",stage:null,tie:phone,since:new Date(at).toLocaleString(),value:"",col,
   wait:incoming?status:undefined,follow:incoming?undefined:status,status:[incoming?"bl":"gr",status],last,
   temp:[],trust:[],events:[],msgs,ports:[],
   intent:{t:point?.text??last,c:0,ev:ids(point?.evidence??[])},
   care:[],mines:financial?[["涉及款项","核实后亲自发送",msgs.filter((m,i)=>turn.includes(lines[i])&&payment.test(m.x??"")).map(m=>m.id)]]:[],
   play:base.why,gaps:[],facts:[],
   summary:phone+" · "+msgs.length+" 条上下文 · "+status,reminder:[action?.text??"信息不足，先核对聊天记录",ids(action?.evidence??[])],
   drafts:[base]};
 return [c,{id:conversationId(screen),name,org:app,stage:0,temp:0,tw:null,val:0,ws:null,note:point?.text??last,col}];
}

export const storage="loop.business.captures.v1";
export function hasNewReply(before:ConversationScreen,after:ConversationScreen,text:string){
 const a=before.lines,b=after.lines;
 // Older bubbles may scroll out of view. Match only the newly appended suffix.
 const shared=overlap(a,b);
 const match=(line:ConversationScreen["lines"][number])=>line.side==="me"&&line.text===text;
 return (!a.length||shared>0)&&b.slice(shared).some(match);
}
export function validCapture(screen:ConversationScreen){
 const title=screen.title.trim();
 if(screen.package==="com.tencent.mm"&&/^微信(?:[（(]\d+\+?[）)])?$/.test(title.replace(/\s/g,"")))return false;
 return title.length>0&&!/^(?:(?:我的|对方)?资料卡|聊天信息|聊天记录|聊天详情|通讯录|朋友圈|搜索结果)$/.test(title)&&!/^\d{1,3}(?:[:：]\d{2})?$/.test(title);
}
export function load():History{
 try{
   const raw=JSON.parse(localStorage.getItem(storage)??"{}")??{};
   const history:History={};
   for(const [id,rows] of Object.entries(raw)){
     if(!Array.isArray(rows))continue;
     const valid=rows.filter(row=>{
       const s=row?.screen;
       return s&&typeof s.title==="string"&&Number.isFinite(row.at)&&conversationId(s)===id
         &&validCapture(s)&&[s.lines,row.context??[]].every(lines=>Array.isArray(lines)&&lines.every(l=>
           typeof l?.text==="string"&&["me","other","unknown"].includes(l.side)));
     });
     if(valid.length)history[id]=valid.slice(-9);
   }
   return history;
 }catch{return {}}
}
