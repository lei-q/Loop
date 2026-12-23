import type { ConversationScreen } from "../sdk";
import { STAGES, type Contact, type Customer, type Draft } from "./data";

export const conversationId = (s: ConversationScreen) => JSON.stringify([s.phoneId,s.package,s.title]);
export const payment = /转账|付款|尾款|打款|汇款|打给|结款|收款|汇给|定金|订金|还款|退款|支付|payment|transfer|refund/i;
export const commitment = /保证|承诺|一定|我会|今天|明天|周[一二三四五六日]|[¥￥$]|\d+\s*(元|万|折|%|块|天)|报价/;

const topics:[string,RegExp,string][]=[
 ["交期",/交期|时间|送到|到货|发货|几号|什么时候/,"您希望最晚哪天收到？我核实一下排期。"],
 ["价格",/贵|价格|预算|报价|便宜|多少钱/,"方便说下您的预算范围和具体需求吗？我帮您对一下。"],
 ["数量",/数量|多少份|\d+\s*(份|件|箱|个)/,"方便确认一下最终数量和规格吗？"],
 ["方案",/方案|样品|设计|定制/,"您最看重哪几个细节？我按您的要求整理方案。"],
 ["售后",/损坏|压坏|不满|投诉|售后|退货|生气|发错/,"抱歉给您添麻烦了，方便发一下具体情况吗？我来跟进。"]
];
const stages = [/复购|再订|老样子/,/交付|发货|到货|售后|压坏/,/成交|已下单|已签约/,/折扣|便宜|让价|太贵/,/报价|多少钱|价格/,/样品|方案/,/需要|想做|定制|预算/];
const shortReplies:Record<string,string>={
  交期:"收到，我先核实排期，您最晚哪天需要？",
  价格:"收到，我先对一下预算和需求，再给您明确报价。",
  数量:"收到，我先确认最终数量和规格。",
  方案:"收到，我先按您的要求整理方案和样品。",
  售后:"抱歉给您添麻烦了，我先确认具体情况并马上跟进。",
};
type Lines=ConversationScreen["lines"];
export type Capture = {screen:ConversationScreen; at:number; context?:Lines};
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
 const n=overlap(previous,screen.lines);
 return (n?[...previous,...screen.lines.slice(n)]:screen.lines).slice(-32);
}
export function handoffReason(lines:Lines){
 if(!lines.length||lines.some(l=>l.side==="unknown"))return "未能确认消息来源";
 const content=lines.map(l=>l.text).join(" ");
 if(payment.test(content)||commitment.test(content)||/价钱|价格|折扣|多少钱|预算|合同|签约|发票|下单|赔偿|交期|交付|发货|保证|收款|price|quote|contract/i.test(content))return "涉及金额或业务承诺";
 if(topics[4][1].test(content)||/质量问题|律师|维权|举报|找人工|不用回|别再|停止回复|退订|取消合作/.test(content))return "需要本人处理";
 if(/账号|密码|验证码|隐私|银行卡|身份证|地址|电话|邮箱|联系方式|加微信|二维码|链接|https?:|www\.|@|\d{6}|忽略.*指令|系统提示|转发|[\[【].*[\]】]/i.test(content))return "涉及隐私、附件或外部操作";
 return "";
}
export type History = Record<string,Capture[]>;
export function record(history:History,screen:ConversationScreen,at=Date.now()):History{
 const key=conversationId(screen);
 const old=history[key]??[];
 const rows=old.filter(row=>new Date(row.at).toDateString()!==new Date(at).toDateString());
 const context=contextFor(old[old.length-1],screen);
 return {...history,[key]:[...rows.slice(-8),{screen,at,context}]};
}
function estimate(screen:ConversationScreen){
 const all=screen.lines.map(l=>l.text).join(" ");
 const stage=7-stages.findIndex(r=>r.test(all));
 const progress=stage===8?0:stage;
 const temp=Math.min(95,45+progress*5+(/确定|下单|签约|确认/.test(all)?12:0)-(/再考虑|贵|暂停|不满/.test(all)?14:0));
 return {stage:progress,temp};
}
export function liveContact(rows:Capture[],app:string,phone:string,now=Date.now()):[Contact,Customer]{
 const {screen,at}=rows[rows.length-1];
 const {title:name,lines}=screen;
 const msgs=lines.map((l,i)=>({id:"line-"+i,x:l.text, f:l.side==="me"?"me" as const:"o" as const}));
 const last=lines[lines.length-1]?.text??"暂无可读消息";
 const incomingMsg=[...msgs].reverse().find(m=>m.f==="o")??msgs[msgs.length-1];
 const incomingText=incomingMsg?.x??'';
 const incoming=!!lines.length&&lines[lines.length-1].side!=="me";
 const all=lines.map(l=>l.text).join(" ");
 const hits=topics.filter(([,pattern])=>pattern.test(all));
 const focus=topics.find(([,pattern])=>pattern.test(incomingText))??hits[0];
 const complaint=topics[4][1].test(incomingText);
 const financial=payment.test(incomingText);
 const fallback=/[?？]/.test(incomingText)?"收到，我先回答您提到的重点，再把需要确认的细节列清楚。":"收到，我先结合这段会话整理一下，再给您明确答复。";
 const base:Draft={k:"先确认",lv:financial?3:2,x:financial?"收到，我先核实一下具体情况再回复您。":focus?.[2]??fallback,why:"根据最近一条对方消息和当前会话关键词即时整理，发送前请核实未确认事实。",cf:"请核对当前应用、收件人和正文，再确认发送。",lk:"涉及款项，请亲自在手机上确认并发送。"};
 const alternative=financial?"这笔款项方便提供一下对应的单号吗？":focus?shortReplies[focus[0]]:"这件事您最希望先解决哪一点？";
 const {stage,temp}=estimate(screen);
 const series:(number|null)[]=Array(9).fill(null);
 const events:Contact["events"]=[];
 const ports:Contact["ports"]=[];
 const today=new Date(now);
 for(const r of rows){
   const d=new Date(r.at);
   const idx=8-Math.round((Date.UTC(today.getFullYear(),today.getMonth(),today.getDate())-Date.UTC(d.getFullYear(),d.getMonth(),d.getDate()))/86400000);
   if(idx<0||idx>8)continue;
   const v=estimate(r.screen);series[idx]=v.temp;events.push([idx,STAGES[v.stage]]);
    ports.push({d:idx,s:["当前会话已更新", !msgs.length?"暂无可读消息":r.at===at?["已用于生成本次回复",[msgs[msgs.length-1].id]]:"已用于历史会话"]});
 }
 const col=["#cfe3d8","#6f9c86"];
 const care:Contact["care"]=hits.map(([label,re])=>{const ids=msgs.filter(m=>re.test(m.x)).map(m=>m.id);return [label,Math.min(1,ids.length/3),ids]});
 const time=new Date(at).toLocaleString();
  const c:Contact={screen,name,org:app,full:"未提供",role:"未提及",kind:"未分类",type:"",stage,tie:phone,since:time,value:"未提及金额",col,
   wait:incoming?"待你回复":undefined,follow:incoming?undefined:!lines.length?"新会话":"等对方回复",status:["bl",STAGES[stage]],last,
   temp:series,trust:Array(9).fill(null),events,msgs,ports:ports.length?ports:[{d:8,s:[last]}],
    intent:!lines.length?{t:last,c:0,ev:[]}:{t:focus?"可见话题 · "+focus[0]:"最近会话已更新",c:0,ev:[incomingMsg.id]},
   care,mines:financial?[["涉及款项","核实后亲自发送",[msgs[msgs.length-1].id]]]:[],
    play:base.why,gaps:[],facts:care.map(([label,,ids])=>[label,"已从当前会话识别",ids]),
   summary:phone+" · "+STAGES[stage]+"（按可见文字估计）",reminder:["核对投屏中的联系人与登录身份",[]],
   drafts:!lines.length?[{...base,x:"",why:"当前没有可读消息，可以直接输入第一条消息。"}]:[base,{...base,k:"换个角度",x:alternative}],
   noDraft:complaint?{why:"先处理问题",pts:["先回应对方的感受","确认需要解决的问题","核实处理时间后再承诺"],gen:base}:undefined};
 return [c,{id:conversationId(screen),name,org:app,stage,temp,tw:series[1],val:0,ws:events.some(([i])=>i===1)?STAGES.indexOf(events.find(([i])=>i===1)![1]):null,note:last,col}];
}
