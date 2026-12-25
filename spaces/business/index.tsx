import { useViewState } from "../sdk";
import {useEffect,useMemo,useRef,useState} from "react";
import {Direction,direction,loadPreferences,preferenceKey,type Preferences} from "./Direction";
import type {ConversationScreen,SpaceProps,ModelDraft} from "../sdk";
import {contacts,customers,reminders,summaries,TIES,STAGES,type Contact,type Customer} from "./data";
import {commitment,payment,conversationId,record,liveContact,overlap,handoffReason,type History} from "./live";
import {Avatar,Tag,Evidence,type Sent} from "./common";
import {Agenda,Review} from "./Agenda";
import {CustomerMap} from "./CustomerMap";
import {Profile} from "./Profile";
import {Phone} from "./Phone";
import {defaultModeKey,defaultReplyMode,replyDecision,replyModes,type ReplyMode} from "./replyMode";
import {excludedChats,excludedKey,exclusionId,RemoveButton,RemoveDialog} from "./History";
import "./style.css";

type Panel="chat"|"map"|"today";
type DraftState={request?:{previous?:string};pick?:number;edits?:Record<number,string>;review?:boolean;generated?:boolean;placed?:string;pending?:{text:string;before:ConversationScreen};model?:string;source?:ModelDraft;problem?:string;previous?:string;fallback?:boolean;autoTurn?:string};
type Hosting={id:string;token:string;limit:number;sent:number;turn?:string;replies:string[]};
type Bridge=NonNullable<SpaceProps["conversation"]>;
type Props=SpaceProps & {bridge:Bridge};
const storage="loop.business.captures.v1";
const pauseKey="loop.business.paused";
function hasNewReply(before:ConversationScreen,after:ConversationScreen,text:string){
 const a=before.lines,b=after.lines;
 // Older bubbles may scroll out of view. Match only the newly appended suffix.
 const shared=overlap(a,b);
 const match=(line:ConversationScreen["lines"][number])=>line.side==="me"&&line.text===text;
 return (!a.length||shared>0)&&b.slice(shared).some(match);
}
function validCapture(screen:ConversationScreen){
 const title=screen.title.trim();
 if(screen.package==="com.tencent.mm"&&/^微信(?:[（(]\d+\+?[）)])?$/.test(title.replace(/\s/g,"")))return false;
 return title.length>0&&!/^(?:(?:我的|对方)?资料卡|聊天信息|聊天记录|聊天详情|通讯录|朋友圈|搜索结果)$/.test(title)&&!/^\d{1,3}(?:[:：]\d{2})?$/.test(title);
}
function load():History{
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

function followup(m:Customer):Contact{
 const draft="您好"+m.name+"，上次聊的事情有需要我配合的地方吗？";
 return {...m,full:m.name,tie:"A",since:"跟进记录",kind:"客户",type:"",role:"",value:"¥"+m.val+" 万",
 last:m.note,follow:"该跟进了",status:["am","跟进"],msgs:[],summary:STAGES[m.stage],reminder:[m.note,[]],
 temp:[null,null,null,null,null,null,null,null,m.temp],trust:[],events:[],ports:[{d:8,s:[m.note]}],
 intent:{t:m.note,c:0,ev:[]},care:[],mines:[],play:"先确认对方进度。",gaps:[],facts:[],
 drafts:[{k:"跟进",lv:1,x:draft,why:"问清还需要什么，给对方留出回应的空间。"}]};
}

function Excerpts({contact,ids,close}:{contact:Contact;ids:string[];close:()=>void}){
 const lines=contact.msgs.filter(m=>ids.includes(m.id));
 if(!lines.length)return null;
 return <div className="excerpts">
   <div className="line"><b>会话原文 · {lines.length} 条</b><button className="btn gh sm" onClick={close}>收起原文</button></div>
   <div className="transcript">{lines.map(m=><p key={m.id}><span className="lbl">{m.f==="me"?"我":m.f==="o"?"对方":"来源不明"}</span> {m.x}</p>)}</div>
 </div>
}

export default function Business(props:SpaceProps){
 if(!props.conversation)return <div className="page">请更新桌面端以使用商务空间。</div>;
 return <Workspace {...props} bridge={props.conversation}/>;
}

// Keep unfinished work when navigating to another Loop page. Never resume an in-flight send.
let workspace:{sent:Sent;drafts:Record<string,DraftState>;extra:Record<string,Contact>}={sent:{},drafts:{},extra:{}};
// Share the same waiting rule with Today without starting a phone session.
const needsReply=(book:Record<string,Contact>,sent:Sent)=>Object.keys(book).filter(id=>book[id].wait&&!sent[id]);
export function waitingCount(preview:boolean,phones:string[]){
  if(preview)return needsReply({...contacts,...workspace.extra},workspace.sent).length;
  return Object.entries(load()).filter(([id,records])=>{
    const latest=records[records.length-1].screen;
    return phones.includes(latest.phoneId)&&!workspace.sent[id]&&latest.lines[latest.lines.length-1]?.side==="other";
  }).length;
}
function Workspace({bridge,assistant,devices=[],tab,badge,toast,insights}:Props){
 const preview=bridge.preview;
 const [history,save]=useState<History>(()=>preview?{}:load());
 const [paused,pause]=useState(()=>!preview&&localStorage.getItem(pauseKey)==="1");
 const [preferences,setPreferences]=useState(loadPreferences);
 const [defaultMode,setDefaultMode]=useState(defaultReplyMode);
 const [query,search]=useState("");
 const [removing,remove]=useState("");
 const [excluded]=useState(excludedChats);
 const [ignored,ignore]=useState("");
 const [state,update]=useState(workspace);
 useEffect(()=>{workspace=state},[state]);
 const {sent,drafts,extra}=state;
 // A capture array changes only for the chat just read. Reuse the other
 // profiles across mirror refreshes and phone switches.
 const [profiles]=useState(()=>new WeakMap<History[string],{day:string;stage?:number;contact:Contact;customer:Customer}>());
 const {book,rows}=useMemo(()=>{
   if(preview)return {book:{...contacts,...extra},rows:customers};
   const book:Record<string,Contact>={},rows:Customer[]=[];
   const day=new Date().toDateString();
   for(const [id,records] of Object.entries(history).sort((a,b)=>b[1][b[1].length-1].at-a[1][a[1].length-1].at)){
     const s=records[records.length-1].screen;
     const p=devices.find(p=>p.id===s.phoneId);
     if(!p)continue;
     const chosen=preferences[id]?.stage;
     const cached=profiles.get(records);
     if(cached&&cached.day===day&&cached.stage===chosen&&cached.contact.tie===p.name){
       book[id]=cached.contact;rows.push(cached.customer);continue;
     }
     const [contact,customer]=liveContact(records,bridge.appName(s.package),p.name);
     if(chosen!==undefined&&STAGES[chosen]){
       customer.stage=contact.stage=chosen;contact.status=["bl",STAGES[chosen]];
       const latest=contact.events[contact.events.length-1];
       if(latest)latest[1]=STAGES[chosen];
       contact.summary=p.name+" · "+STAGES[chosen]+"（已设阶段）";
     }
     contact.avatarStyle=customer.avatarStyle=bridge.defaultAvatarStyle?.(id);
     profiles.set(records,{day,stage:chosen,contact,customer});
     book[id]=contact;rows.push(customer);
   }
   return {book,rows};
 },[preview,history,devices,extra,bridge,preferences,profiles]);
 const [panel,setPanel]=useViewState<Panel>("panel",tab==="today"||tab==="map"?tab:"chat");
 // A live space must start from the phone's current screen. Reusing the first
 // stored conversation here can open an unrelated historical chat before the
 // first read has completed.
 const [cur,select]=useState(preview?(Object.keys(book)[0]??""):"");
 const [phoneId,phone]=useState(book[cur]?.screen?.phoneId??devices[0]?.id??"");
 const device=devices.find(p=>p.id===phoneId)??devices[0];
 const [mapSel,setMap]=useState(preview?"zhao":cur);
 const [drawer,draw]=useState<{profile?:string;review?:boolean}|null>(null);
 const [marks,mark]=useState<string[]>([]);
 const [alt,alternatives]=useState(false);
 const [prompt,ask]=useState<"confirm"|"manual"|null>(null);
 const [busy,setBusy]=useState<"open"|"read"|"place"|"generate"|"typing"|"write"|null>(null);
 const [manual,take]=useState(false);
 const [input,type]=useState("");
 const [notice,note]=useState("");
 const [syncError,setSyncError]=useState("");
 const [modelBusy,generating]=useState("");
 const modelSeq=useRef(0);
 const readSeq=useRef(0);
 const [initial,loading]=useState(!preview&&!paused&&panel==="chat"&&!!device);
 const [conflict,setConflict]=useState<{token:string;place:boolean}|null>(null);
 const [writeError,report]=useState("");
 const [checking,verify]=useState(false);
 const [setup,configure]=useState(false);
 const [limit,setLimit]=useState(3);
 const [hosting,setHosting]=useState<Hosting|null>(null);
 const [handoff,explain]=useState("");
 const [countdown,count]=useState(0);
 const hostRef=useRef<Hosting|null>(null);
 const hostSeq=useRef(0);
 const opening=useRef(0);
 const dispatch=useRef<DraftState["pending"]>(undefined);
 const turnSeq=useRef(0);
 const liveRef=useRef<ConversationScreen|null>(null);
 const lastRead=useRef(0);
 const pinned=useRef<{id:string,reason:"open"|"write"}|null>(null);
 const timer=useRef(0);
 const historyRef=useRef(history);
 const busyRef=useRef(busy);
 const curRef=useRef(cur);
 historyRef.current=history;
 busyRef.current=busy;
 curRef.current=cur;
 const root=useRef<HTMLElement>(null);
 const c=book[cur],ds=drafts[cur]??{};
 const prefs=preferences[cur]??{};
 const choices=ds.generated&&c?.noDraft?[c.noDraft.gen]:c?.drafts??[];
 const i=ds.pick??Math.max(0,choices.findIndex(x=>x.rec)),d=choices[i];
 const tail=c?.screen?.lines.slice(-1)[0];
 const answered=tail?.side==="me"&&!ds.model&&!ds.edits;
 const awaitingModel=!!hosting?.turn&&hosting.turn!==ds.autoTurn;
 const text=awaitingModel?"":ds.edits?.[i]??ds.model??(answered?"":d?.x??"");
 const captures=history[cur];
 const context=tail?captures?.[captures.length-1]?.context??c?.screen?.lines:[];
 const contextKey=JSON.stringify([cur,!!tail,context]);
 const mode=prefs.mode??defaultMode;
 const decision=replyDecision(mode,context??[],c?.screen?.empty??true);
 const willDraft=decision.draft&&!c?.noDraft&&!ds.edits&&!ds.pending;
 const waiting=needsReply(book,sent);
 const clock=()=> "09:"+String(42+Object.keys(sent).length);
 const tie=preview&&c?TIES[c.tie as keyof typeof TIES]:null;
 const sender=tie?.n??device?.name;
 const level=d?.lv===3||payment.test(text)?3:d?.lv===2||commitment.test(text)?2:1;
 const [active,setActive]=useState("");
 const liveReady=preview||!c?.screen||active===cur&&!syncError;
 const progress=preview||!device||panel!=="chat"?""
   :busy==="open"?"正在进入「"+c?.name+"」"
   :busy==="write"?"正在写入并发送回复"
   :busy==="place"?"正在写入手机输入框"
   :checking?"正在检查聊天记录"
   :initial||busy==="read"?"正在读取手机会话":"";
 const frozen=!!busy||!!progress;
 const switching=busy==="open";
 const canBrowse=switching||!frozen||initial&&!busy&&!checking;
 const held=!!device&&bridge.held(device.id);
 const autoReady=!!hosting?.turn&&hosting.turn===ds.autoTurn&&!!ds.model&&!ds.fallback&&!ds.edits;
 function host(value:Hosting|null){
   hostRef.current=value;setHosting(value);
 }
 function stop(reason=""){
   const h=hostRef.current;
   hostSeq.current++;
   configure(false);
   if(!h)return;
   host(null);count(0);explain(reason);
   void bridge.stopHosting(h.token).catch(()=>{});
 }
 async function startHosting(){
   if(!c?.screen||!assistant||!liveReady||frozen||held||!c.screen.empty||!tail||tail.side==="unknown"||ds.pending||busyRef.current)return;
   const request=++hostSeq.current;
   readSeq.current++;busyRef.current="read";setBusy("read");explain("");
   try{
     const token=await bridge.host(c.screen,limit);
     if(request!==hostSeq.current||curRef.current!==cur||document.hidden){
       void bridge.stopHosting(token).catch(()=>{});return;
     }
     if(ds.edits)changeDraft({edits:undefined});
     host({id:cur,token,limit,sent:0,replies:[]});
     configure(false);note("");report("");
   }catch(e){explain(String(e))}
   finally{busyRef.current=null;setBusy(null)}
 }
 useEffect(()=>{
   const hide=()=>{if(document.hidden)stop("页面已隐藏，托管已停止。")};
   document.addEventListener("visibilitychange",hide);
   return()=>{
     document.removeEventListener("visibilitychange",hide);
     hostSeq.current++;
     const h=hostRef.current;
     hostRef.current=null;
     if(h)void bridge.stopHosting(h.token).catch(()=>{});
   }
 },[]);
 useEffect(()=>{
   if(hosting&&(panel!=="chat"||cur!==hosting.id||!device||device.id!==c?.screen?.phoneId||held&&!busyRef.current&&!checking)){
     stop("会话切换或手机已接管，托管已停止。");
   }
 },[cur,panel,device?.id,held,checking,hosting?.id]);
 useEffect(()=>{
   if(!autoReady||!hosting||frozen||!liveReady||held)return;
   const turn=hosting.turn;
   count(3);
   let remaining=3;
   const id=window.setInterval(()=>{
     count(--remaining);
     if(remaining>0)return;
     window.clearInterval(id);
     if(hostRef.current?.turn===turn&&!document.hidden&&!busyRef.current)void begin(false,undefined,turn);
   },1000);
   return()=>{window.clearInterval(id);count(0)};
 },[autoReady,hosting?.turn,frozen,liveReady,held]);
 useEffect(()=>{badge?.(waiting.length)},[waiting.length]);
 useEffect(()=>()=> {
   clearTimeout(timer.current);readSeq.current++;modelSeq.current++;opening.current++;
   // Leaving the space cannot cancel a native send already in progress.
   // Keep it unconfirmed until the next visit can check the phone.
   const pending=dispatch.current;
   if(pending){
     const id=conversationId(pending.before);
     workspace={...workspace,drafts:{...workspace.drafts,[id]:{pending,edits:{0:pending.text}}}};
   }
 },[]);
 useEffect(()=>{if(preview&&marks.length){const t=setTimeout(()=>mark([]),2400);return ()=>clearTimeout(t)}},[marks,preview]);
 function changeDraft(part:DraftState){
   setConflict(null);report("");
   update(s=>({...s,drafts:{...s.drafts,[cur]:{...s.drafts[cur],...part}}}));
 }
 function reset(){
   stop();explain("");
   ask(null);alternatives(false);take(false);type("");mark([]);draw(null);note("");report("");setConflict(null);
 }
 async function startOpen(id:string,screen:ConversationScreen){
   const request=++opening.current;
   readSeq.current++;invalidateModel();ignore("");
   busyRef.current="open";setBusy("open");setActive("");setSyncError("");
   try{
     const opened=await bridge.open(screen);
     if(request!==opening.current||curRef.current!==id)return;
     const actual=opened??await bridge.read(screen.phoneId);
     if(request!==opening.current||curRef.current!==id)return;
     if(!actual||!validCapture(actual)||conversationId(actual)!==id)throw Error("手机没有进入所选会话，请重试。");
     applyScreen(actual,true);
   }catch(e){
     if(request===opening.current&&curRef.current===id)setSyncError("无法进入「"+screen.title+"」· "+String(e));
   }finally{
     if(request===opening.current){busyRef.current=null;setBusy(null)}
   }
 }
 function canLeave(){
   return !hostRef.current||confirm("切换会停止当前托管。返回会话后需重新核对并开启，继续切换？");
 }
 function open(id:string){
   if(!canBrowse||busyRef.current&&busyRef.current!=="open")return;
   if(id===cur&&panel==="chat"&&(switching||liveReady)){closeDrawer();return}
   if(!canLeave())return;
   loading(false);reset();select(id);setPanel("chat");type(drafts[id]?.placed??"");
   const screen=book[id]?.screen;
   if(screen){
     pinned.current={id,reason:"open"};curRef.current=id;phone(screen.phoneId);
     void startOpen(id,screen);
   }
 }
 function switchPanel(p:Panel){
   if(frozen||p===panel||!canLeave())return;
   stop();ask(null);draw(null);mark([]);setPanel(p);
   if(!preview){setActive("");liveRef.current=null;loading(!paused&&p==="chat"&&!!device)}
 }
 function map(id:string){if(id)setMap(id);switchPanel("map")}
 function show(ids:string[]){mark([...ids])}
 function viewProfile(id:string){
   if(!canLeave())return;
   stop();mark([]);draw({profile:id})
 }
 function closeDrawer(){mark([]);draw(null)}
 function quote(id:string){
   if(book[id]){open(id);return}
   const key=Object.keys(book).find(k=>book[k].msgs.some(m=>m.id===id));
   if(key){open(key);show([id])}else map(id)
 }
 function prepare(m:Customer){
   update(s=>({...s,extra:{...s.extra,[m.id]:followup(m)}}));open(m.id);
 }
 function storeHistory(next:History){
   historyRef.current=next;save(next);
   try{localStorage.setItem(storage,JSON.stringify(next))}catch{toast("本机空间不足，只在本次打开期间保留记录",true)}
 }
 function requestRemoval(id:string){
   if(frozen||busyRef.current||!canLeave())return;
   stop();readSeq.current++;remove(id);
 }
 async function removeChat(id:string){
   const key=await exclusionId(id);
   const next={...historyRef.current},settings={...preferences};
   delete next[id];delete settings[id];
   // Save the smaller collections first so a full store can still be cleaned.
   localStorage.setItem(storage,JSON.stringify(next));
   localStorage.setItem(preferenceKey,JSON.stringify(settings));
   localStorage.setItem(excludedKey,JSON.stringify([...excluded,key]));
   excluded.add(key);
   readSeq.current++;historyRef.current=next;save(next);setPreferences(settings);
   update(s=>{
     const drafts={...s.drafts},sent={...s.sent};
     delete drafts[id];delete sent[id];
     return {...s,drafts,sent};
   });
   if(mapSel===id)setMap("");
   if(curRef.current===id){
     invalidateModel();reset();pinned.current=null;liveRef.current=null;
     curRef.current="";select("");setActive("");setSyncError("");
     if(active===id)ignore(id);
   }
   toast("已删除本机记录，手机上的聊天仍保留");
 }
 function invalidateModel(){
   modelSeq.current++;
   generating("");
 }
 function suggest(screen:ConversationScreen,previous?:string){
   const id=conversationId(screen);
   if(!assistant)return;
   const seq=++modelSeq.current;
   generating(id);
   const turn=hostRef.current?.turn;
   const rows=historyRef.current[id];
   const last=rows?.[rows.length-1];
   const lines=screen.lines.length?last?.context??screen.lines:[];
   const task=assistant.draftReply({...screen,lines},previous,!!turn,{
     ...direction(prefs,c.stage??0),sessionId:last?.sessionId
   });
   let timeout:number;
   const deadline=new Promise<never>((_,reject)=>{timeout=window.setTimeout(()=>reject(Error("起草超时")),30000)});
   void Promise.race([task,deadline]).then(value=>{
     if(seq!==modelSeq.current||curRef.current!==id)return;
     const answer=value.text.trim().replace(/[\r\n]+/g," ");
     if(!answer||answer===previous?.trim())throw Error("重复草稿");
     if(turn&&answer.includes("交给本人")){
       stop("Loop 判断这条消息需要你处理，托管已停止。");
       changeDraft({edits:{0:""}});return;
     }
     const h=hostRef.current;
     const reason=handoffReason([{side:"me",text:answer}]);
     const duplicate=h?.replies.includes(answer)||lines.some(l=>l.side==="me"&&l.text.trim()===answer);
     if(turn&&h?.turn===turn&&(reason||duplicate||answer.length>240)){
       stop((reason||"回复重复或过长")+"，已留作草稿。");
     }
     changeDraft({request:undefined,model:answer,source:value,problem:undefined,fallback:false,autoTurn:turn});
   }).catch(error=>{
     if(seq===modelSeq.current&&curRef.current===id){
       if(turn)stop("模型没有给出可用回复，托管已停止。");
       const detail=String(error);
       const problem=detail.includes("配置")?"请在设置中配置对话或回复模型。":detail.includes("超时")?"模型起草超时。":/重复|新.*草稿/.test(detail)?"模型没有返回不同的内容。":"模型暂时无法起草。";
       changeDraft({request:undefined,fallback:true,problem,model:undefined,source:undefined});
     }
   }).finally(()=>{window.clearTimeout(timeout);if(seq===modelSeq.current)generating("")});
 }
 // Keep the model response scoped to one visible conversation and one turn.
 useEffect(()=>{
   if(!c?.screen||active!==cur||panel!=="chat")return;
   if(hosting?.turn&&c.noDraft){
     stop("上一轮的售后问题仍需你处理，托管已停止。");return;
   }
   if(ds.request&&!ds.pending){
     suggest(c.screen,ds.request.previous);
   }else if((hosting?.turn||!hosting&&decision.draft)&&tail?.side==="other"&&!ds.pending&&!ds.model&&!ds.edits&&!ds.fallback&&!ds.previous&&(!c.noDraft||ds.generated)){
     suggest(c.screen);
   }
   return invalidateModel;
 },[contextKey,active,panel,hosting?.turn,!!hosting,!!ds.pending,ds.request,mode,decision.draft]);
 function savePreferences(id:string,next:Preferences){
   const values={...preferences,[id]:next};
   setPreferences(values);
   try{localStorage.setItem(preferenceKey,JSON.stringify(values))}catch{toast("本机空间不足，设置只在本次打开期间有效",true)}
 }
 function applyPreferences(next:Preferences){
   if(!c.screen||!liveReady||frozen||hosting||ds.pending)return;
   savePreferences(cur,{...next,followUp:prefs.followUp,mode:prefs.mode});
   if(!willDraft){
     invalidateModel();ask(null);
     changeDraft({request:undefined,model:undefined,source:undefined,problem:undefined,previous:ds.model??ds.previous});
     return;
   }
   if(sent[cur])update(s=>{const sent={...s.sent};delete sent[cur];return {...s,sent}});
   regenerate(true);
 }
 function chooseMode(value:ReplyMode|undefined,global=false){
   if(hostRef.current||ds.pending||busyRef.current)return;
   if(global&&value){
     setDefaultMode(value);
     try{localStorage.setItem(defaultModeKey,value)}catch{toast("默认回复方式仅本次有效",true)}
     // A suspended request must not restart when revisiting a chat that
     // now inherits manual mode. Keep human edits and unresolved sends.
     update(state=>{
       const drafts={...state.drafts};
       for(const [id,draft] of Object.entries(drafts)){
         if(preferences[id]?.mode||draft.pending)continue;
         drafts[id]=draft.edits?{edits:draft.edits,review:draft.review,generated:draft.generated}:{};
       }
       return {...state,drafts};
     });
     if(prefs.mode)return;
   }else if(cur)savePreferences(cur,{...prefs,mode:value});
   if(!cur||mode===(value??defaultMode))return;
   invalidateModel();ask(null);configure(false);note("");explain("");
   changeDraft({model:undefined,source:undefined,problem:undefined,previous:undefined,
     request:undefined,fallback:false,autoTurn:undefined});
 }
 function regenerate(changedDirection=false){
   stop();
   if(!c.screen){alternatives(!alt);return}
   invalidateModel();ask(null);note("");
   const previous=text.trim()?text:ds.previous;
   // Keep the previous version available for undo. A new stage or style starts
   // from the conversation itself, without sending the old direction as a draft.
   const request={previous:changedDirection?undefined:previous};
   changeDraft({request,previous,review:false,edits:undefined,model:undefined,source:undefined,fallback:false,problem:undefined,generated:true});
 }
 function rethink(){regenerate()}
 function applyScreen(screen:ConversationScreen,choose=false){
   ignore("");
   liveRef.current=screen;lastRead.current=Date.now();
   const id=conversationId(screen);
   const before=historyRef.current,records=before[id],prev=records?.[records.length-1];
   const oldTail=prev?.screen.lines.slice(-1)[0],last=screen.lines.slice(-1)[0];
   const shared=overlap(prev?.screen.lines??[],screen.lines);
   const added=screen.lines.slice(shared);
   const linesChanged=!prev||JSON.stringify(prev.screen.lines)!==JSON.stringify(screen.lines);
   const changed=last?.text!==oldTail?.text||last?.side!==oldTail?.side||shared>0&&added.length>0
     ||linesChanged&&!!oldTail&&!shared&&!overlap(screen.lines,prev.screen.lines);
   if(linesChanged||new Date(prev.at).toDateString()!==new Date().toDateString()){
     storeHistory(record(before,screen));
   }else if(prev.screen.focused!==screen.focused||prev.screen.empty!==screen.empty){
     const next={...before,[id]:[...records.slice(0,-1),{...prev,screen}]};
     historyRef.current=next;save(next);
   }
   setSyncError("");setActive(id);
   if(id!==curRef.current)ask(null);
   if(choose||pinned.current?.id===id)pinned.current=null;
   if(!pinned.current&&curRef.current!==id){
     reset();select(id);curRef.current=id;
   }
   if(screen.empty&&id===curRef.current)setConflict(null);
   const pending=drafts[id]?.pending;
   const echoed=pending&&screen.empty&&hasNewReply(pending.before,screen,pending.text);
   let h=hostRef.current;
   if(h&&(!pending||echoed)){
     if(echoed){
       h={...h,sent:h.sent+1,turn:undefined,replies:[...h.replies,pending.text]};
       host(h);
       if(h.sent>=h.limit){stop("已完成 "+h.limit+" 轮托管，现已交还给你。");h=null}
     }
     if(h){
       const fresh=echoed?added.slice(added.findIndex(l=>l.side==="me"&&l.text===pending.text)+1):added;
       const disconnected=prev?.screen.lines.length&&!shared;
       if(h.id!==id||!screen.empty||disconnected||!echoed&&fresh.some(l=>l.side!=="other")){
         stop("会话、输入框或消息来源发生变化，托管已停止。");
       }else if(fresh.length){
         const reason=handoffReason(fresh);
         if(reason||fresh.some(l=>l.side!=="other")||!echoed&&drafts[id]?.edits){
           stop((reason||"请核对新消息和已有草稿")+"，托管已停止。");
         }else host({...h,turn:h.token+"-"+(++turnSeq.current)});
       }
     }
   }
   if(echoed||changed&&!pending){
     update(s=>{
       const old=s.drafts[id];
       const edited=old?.edits?.[old.pick??0];
       const draft=echoed||!edited||last?.side==="me"&&last.text.trim()===edited.trim()
         ?{}:{edits:{0:edited},generated:true,review:true};
       const sent={...s.sent};
       if(echoed&&last?.side==="me"&&last.text===pending.text){
         sent[id]={x:pending.text,t:new Date().toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",hour12:false}),edited:false};
       }else delete sent[id];
       return {...s,sent,drafts:{...s.drafts,[id]:draft}};
     });
     if(curRef.current===id){
       invalidateModel();ask(null);alternatives(false);mark([]);setConflict(null);report("");
       if(echoed){verify(false);note("聊天记录中已看到这条回复。")}
       else if(prev)note("会话有新消息，已更新上下文。");
     }
   }
 }
 async function sync(id:string,choose=false,resume=""){
   const seq=++readSeq.current;
   try{
     const screen=await bridge.read(id);
     if(seq!==readSeq.current)return;
     if(!screen||!validCapture(screen)){
       ignore("");
       stop("手机离开了聊天窗口，托管已停止。");
       setActive("");if(!pinned.current)setSyncError("请打开手机上的具体聊天，确认收件人后即可发送。");ask(null);
       return;
     }
     if(screen.phoneId!==id)throw Error("手机不一致，请重新同步。");
     if(hostRef.current&&hostRef.current.id!==conversationId(screen)){
       stop("手机切换了会话，托管已停止。");
     }
     if(!choose&&pinned.current&&pinned.current.id!==conversationId(screen)){
       setActive("");
       if(pinned.current.reason==="open"&&busyRef.current==="read"){
         setSyncError("手机仍未进入所选会话。请重试，或在手机上打开该会话，Loop 会自动核对。");
       }
       return;
     }
     if(excluded.size){
       const chat=conversationId(screen);
       const key=await exclusionId(chat);
       if(seq!==readSeq.current)return;
       if(excluded.has(key)){
         if(resume!==chat){
           if(curRef.current){invalidateModel();reset();curRef.current="";select("")}
           liveRef.current=null;pinned.current=null;setActive("");setSyncError("");ignore(chat);
           return;
         }
         localStorage.setItem(excludedKey,JSON.stringify([...excluded].filter(v=>v!==key)));
         excluded.delete(key);
       }
     }
     applyScreen(screen,choose);
   }catch(e){
     if(seq!==readSeq.current)return;
     stop("无法确认手机状态，托管已停止。");setSyncError(String(e));setActive("");
   }finally{
     if(seq===readSeq.current)loading(false);
   }
 }
 function read(){return syncNow()}
 async function syncNow(resume="",followPhone=false){
   if(!device||frozen)return;
   localStorage.removeItem(pauseKey);pause(false);
   busyRef.current="read";setBusy("read");note("");
   // Checking a failed switch must not adopt the unrelated chat on the phone.
   const choose=followPhone||pinned.current?.reason!=="open";
   try{await sync(device.id,choose,resume)}finally{busyRef.current=null;setBusy(null)}
 }
 useEffect(()=>{
   if(preview||paused||removing||!device?.id||panel!=="chat")return;
   let running=false;
   const poll=async()=>{
     if(running||busyRef.current||document.hidden)return;
     running=true;
     try{await sync(device.id)}finally{running=false}
   };
   // A successful navigation already returned the verified foreground screen.
   if(checking||liveRef.current?.phoneId!==device.id||Date.now()-lastRead.current>1000)void poll();
   const id=window.setInterval(poll,checking?550:hosting?1400:2000);
   return()=>{readSeq.current++;window.clearInterval(id)};
 },[preview,paused,removing,device?.id,panel,cur,ds.pending,checking,!!hosting]);
 useEffect(()=>{
   if(!checking)return;
   const timeout=window.setTimeout(()=>{stop("发送结果未知，托管已停止。");verify(false)},10000);
   return()=>clearTimeout(timeout);
 },[checking]);
 function finish(x:string,custom=false){
   const edited=x!==d?.x;
   const t="09:"+String(43+Object.keys(sent).length);
   update(s=>({...s,sent:{...s.sent,[cur]:{x,t,edited,prom:!custom&&(!edited||commitment.test(x))?d?.prom:undefined}}}));
   take(false);type("");ask(null);setBusy(null);toast("已从"+sender+" 发给"+c.name);
 }
 function cancel(){
   clearTimeout(timer.current);setBusy(null);type("");toast("已取消，没有发出");
 }
 async function begin(place=false,replace?:string,turn?:string){
   const x=text.trim();
   const h=hostRef.current;
   if(turn){
     if(!h||h.turn!==turn||h.id!==cur||!liveReady||!autoReady||level===3||document.hidden||held||place||replace||!c.screen?.empty){
       stop("会话状态有变化，已停止托管。");return
     }
     host({...h,turn:undefined});
   }else stop();
   if(!x||!liveReady||frozen||busyRef.current||sent[cur]||ds.pending)return;
   ask(null);alternatives(false);
   if(c.screen){
     if(c.screen.phoneId!==device?.id){note("该会话的手机已断开，请检查连接。");return}
     // A background read must never unlock or replace this draft.
     readSeq.current++;invalidateModel();busyRef.current=place?"place":"write";
     setBusy(busyRef.current);note("");report("");setConflict(null);
     pinned.current={id:cur,reason:"write"};
     try{
       const sending=!place&&level!==3;
       if(sending)dispatch.current={text:x,before:c.screen};
       const result=await bridge.write(c.screen,x,sending,replace,turn?h?.token:undefined);
       if(result==="tapped"){
         changeDraft({pending:{text:x,before:c.screen},edits:{[i]:x}});
         verify(true);
       }else if(result.startsWith("conflict:")){
         stop("手机里有不同的草稿，托管已停止。");setConflict({token:result.slice(9),place});
       }else note("已放进手机输入框，请在投屏中核对并亲自发送。");
     }catch(e){
       stop("发送中断，托管已停止。");report(String(e));
     }
     finally{
       dispatch.current=undefined;busyRef.current=null;setBusy(null);
     }
     return;
   }
   setBusy("typing");let n=0;
   function step(){
     n+=Math.ceil(x.length/42);type(x.slice(0,n));
     timer.current=window.setTimeout(n<x.length?step:()=>{if(place){changeDraft({placed:x});setBusy(null)}else finish(x)},n<x.length?40:420);
   }
   timer.current=window.setTimeout(step,40);
 }
 function send(confirmed=false){
   if(!d||!text.trim()||frozen||conflict||manual||sent[cur]||ds.placed||ds.pending)return;
   if(c.screen&&(active!==cur||syncError)){
     ask(null);note(active!==cur?"手机还没有进入这个会话，正在自动切换，请稍候。":syncError);
     return
   }
   invalidateModel();note("");
   if(c.screen&&/[\r\n]/.test(text.trim())){
     note("手机发送仅支持单行，请删除换行后再发送。");return
   }
   if(level===3){ask("manual");return}
   if(!confirmed&&(ds.review||tail?.side==="unknown"||commitment.test(text)||!c.screen&&level===2)){
     ask("confirm");return;
   }
   void begin();
 }
 useEffect(()=>{
   function key(e:KeyboardEvent){
     if(e.defaultPrevented||e.isComposing||e.repeat)return;
     if(document.activeElement!==document.body&&!root.current?.contains(document.activeElement))return;
     if(e.key==="Escape"){if(drawer)closeDrawer();else ask(null)}
     if(!drawer&&!prompt&&!setup&&panel==="chat"&&(e.ctrlKey||e.metaKey)&&e.key==="Enter"&&level!==3&&d
       &&document.activeElement===root.current?.querySelector(".reply textarea")){e.preventDefault();send()}
   }
   window.addEventListener("keydown",key);return ()=>window.removeEventListener("keydown",key);
 });
 function item(id:string){
   const v=book[id],s=sent[id],w=waiting.includes(id);
   const row=<button key={id} className={"citem"+(cur===id?" on":"")+(s?" dim":"")} aria-current={cur===id?"true":undefined} disabled={!canBrowse} onClick={()=>open(id)}>
    {w&&<span className="nd"/>}<Avatar p={v} tie={preview}/>
    <div style={{minWidth:0}}><div className="r1"><span className="chat-name" title={v.name}>{v.name}</span><span className="tm">{w?(preview?v.wait:""):s?.t}</span></div>
    <div className="r2">{s?"你："+s.x:v.last}</div>
    <div className="r3">{s?<Tag tag={["gr","等他回"]}/>:<Tag tag={v.status}/>}{v.follow&&!s&&<Tag tag={["am",v.follow]}/>}{v.screen&&<span className="lbl">{v.org} · {v.tie}</span>}</div></div>
   </button>;
   return preview?row:<div key={id} className="history-row">{row}
     <RemoveButton name={v.name} disabled={frozen} onClick={()=>requestRemoval(id)}/>
   </div>
 }
 function hostingControls(){
   if(preview||!c?.screen||!assistant)return null;
   const edited=!!ds.edits&&!!text.trim();
   const reason=held?"请先交还手机":!liveReady?"等待会话同步":!tail?"还没有可核对的消息":tail.side==="unknown"?"请先核对消息来源":!c.screen.empty?"手机里还有草稿":edited?"先处理正在编辑的草稿":"";
   const disabled=frozen||!!reason||!!ds.request||!!ds.pending||!!conflict||!!prompt;
   return <div className="hosting">
    {hosting?<div className="host-bar on" data-active-hosting>
      <span className="pd"/><b>Loop 托管中</b>
      <span>{hosting.sent} / {hosting.limit} 轮 · {busy==="write"?"正在发送":checking?"核对发送结果":autoReady?Math.max(1,countdown)+" 秒后发送":hosting.turn?"正在起草":"等待对方新消息"}</span>
      <button className="btn sm" onClick={()=>stop("托管已停止，后续由你回复。")}>停止托管</button>
    </div>:setup?<div className="host-setup">
      <b>托管「{c.name}」 · {c.org} · {sender}</b>
      <p>只回复开启后的新消息。每次展示草稿 3 秒后自动发送，期间可停止。涉及报价、付款、承诺或隐私时交还给你。</p>
      <p>请保持商务页和手机会话打开。切换或隐藏页面会停止托管，模型调用按当前设置计费。</p>
      <div className="acts"><label>最多 <select aria-label="托管轮数" value={limit} onChange={e=>setLimit(Number(e.target.value))}>{[3,5,10].map(n=><option key={n} value={n}>{n} 轮</option>)}</select></label>
      <button className="btn pri sm" disabled={disabled} onClick={startHosting}>确认开启自动发送</button>
      <button className="btn gh sm" onClick={()=>stop()}>取消</button></div>
    </div>:<div className="host-bar">
      <span>{reason||"多轮对话 · "+(context?.length??0)+" 条上下文"}</span>
      <button className="btn sm" disabled={disabled} onClick={()=>{explain("");configure(true)}}>Loop 托管</button>
    </div>}
    {handoff&&<div className="host-reason">{handoff}</div>}
   </div>
 }
 function reply(){
   const s=sent[cur];
   if(s&&c.screen)return <div className="done">✓ 已回复 · {s.t}<button className="btn sm" disabled={frozen} onClick={()=>{
     stop();note("");update(v=>{const sent={...v.sent};delete sent[cur];return {...v,sent}});
   }}>继续补充</button></div>;
   if(s)return <><div className="lb2">已回复</div><div className="done">✓ {s.t} 从{sender} 发出<div>{s.edited?"你改过的地方我记住了，下次会更像你。":""}{s.prom&&"「"+s.prom+"」我记下了，到时提醒你。"}一直没回的话，我会备好跟进。</div></div></>;
   if(ds.pending)return checking?<div className="note">已点击发送，正在等待手机显示新消息…</div>:<div className="note rd" role="alert">未在聊天记录中看到这条回复，发送结果未知。已保留草稿，没有自动重发。
    <div className="acts"><button className="btn sm" disabled={frozen} onClick={()=>{changeDraft({pending:undefined});note("请核对投屏，确认消息没有发出后再重试。")}}>已核对，继续编辑</button></div></div>;
   if(manual)return <div className="note">已接管手机，请在手机输入框编辑并按发送。<div className="acts"><button className="btn sm" onClick={()=>take(false)}>交还给 Loop</button></div></div>;
   if(c.noDraft&&!ds.generated&&tail?.side!=="me")return <><div className="lb2">对方有情绪，这条我只给要点，措辞你来定</div>
    <ol className="pts">{c.noDraft.pts.map(p=><li key={p}>{p}</li>)}</ol>
    <div className="acts"><button className="btn pri lg" disabled={frozen} onClick={()=>{if(c.screen){regenerate();return}setBusy("generate");timer.current=window.setTimeout(()=>{changeDraft({generated:true});setBusy(null)},700)}}>{busy==="generate"?"正在按要点写…":"按要点写一条"}</button>
    <button className="btn gh" disabled={frozen} onClick={()=>preview?take(true):changeDraft({generated:true,edits:{0:""}})}>我自己写</button></div></>;
   if(!d)return null;
   const source=ds.source;
   return <><div className="lb2">{c.screen?(modelBusy===cur?"Loop 正在起草…":ds.edits?"已编辑":ds.model?"Loop · "+source?.model+(source?.cacheHit?" · 已复用草稿":source?.cachedTokens?" · 缓存命中 "+source.cachedTokens+" tokens":""):answered?"已回复 · 等对方回复":"撰写消息"):"Loop 帮你备好了"+(choices.length>1?" · "+d.k:"")}</div>
    <textarea aria-label="回复草稿" rows={3} placeholder={switching?"可以先写，核对会话后再发送…":awaitingModel||modelBusy===cur?"Loop 正在根据多轮对话起草…":answered?"可以继续补充…":"输入回复…"} value={text} readOnly={!canBrowse||!!ds.placed} onChange={e=>{stop();invalidateModel();ask(null);changeDraft({request:undefined,edits:{...ds.edits,[i]:e.target.value},problem:undefined,fallback:false})}}/>
    {ds.problem&&!modelBusy?<div className="why2">{ds.problem}{ds.previous?"原稿已保留。":"可以重试或自己写。"}</div>:!answered&&<div className="why2">{c.screen&&ds.model&&!ds.edits?"根据当前会话生成，请核对内容。":d.why}</div>}
    {busy==="typing"||busy==="write"||busy==="place"?<div className="acts"><span className="pd"/>{preview?"正在手机上输入…":"正在操作手机，请稍候…"}{preview&&<button className="btn gh sm" onClick={cancel}>取消</button>}</div>:
    conflict?<div className="note rd" role="alert">手机里有另一份草稿，尚未替换。请核对投屏和当前正文。
      <div className="acts"><button className="btn pri sm" disabled={!liveReady||frozen} onClick={()=>begin(conflict.place,conflict.token)}>{conflict.place?"替换手机草稿":"替换并发送"}</button>
      <button className="btn gh sm" onClick={()=>setConflict(null)}>保留手机草稿</button></div></div>:
    prompt==="confirm"?<div className="note">{ds.review?"消息已更新，请核对原稿是否仍然适用。":tail?.side==="unknown"?"最新消息来源不明，请核对投屏。":text!==d.x?"请核实收件人、金额和承诺。":d.cf}{c.screen&&<div>{device?.name} · {c.org} · {c.name}</div>}<div className="acts"><button className="btn pri sm" disabled={frozen||!liveReady} onClick={()=>send(true)}>确认发出</button><button className="btn gh sm" onClick={()=>ask(null)}>再改改</button></div></div>:
    ds.placed?<div className="note rd">已放进手机输入框，你在手机上按发送就行。<div className="acts"><button className="btn or sm" onClick={()=>take(true)}>接管手机</button></div></div>:
    prompt==="manual"?<div className="note rd">{d.lk??"涉及款项，请在手机上自己按发送。"}<div className="acts"><button className="btn sm" onClick={()=>begin(true)}>放进手机输入框</button><button className="btn gh sm" onClick={()=>ask(null)}>算了</button></div></div>:
    <div className="acts">{!liveReady&&!frozen?<button className="btn pri lg" onClick={read}>核对手机当前会话</button>:<button className="btn pri lg" disabled={!text.trim()||frozen} onClick={()=>send()}>发送 <span className="kbd">Ctrl ↵</span></button>}
    {(choices.length>1||c.screen)&&<button className="btn gh" disabled={frozen||!liveReady||modelBusy===cur} onClick={rethink}>{ds.problem?"重新起草":answered?"帮我补充":alt?"收起":text?"换个思路":"帮我起草"}</button>}
    {c.screen&&ds.previous&&<button className="btn gh sm" onClick={()=>{stop();invalidateModel();changeDraft({request:undefined,previous:undefined,model:undefined,problem:undefined,source:undefined,fallback:false,edits:{[i]:ds.previous!}})}}>恢复上一稿</button>}<span className="from">从{sender} 发</span></div>}
    {alt&&!frozen&&<div className="alt">{choices.map((x,j)=>j!==i&&<button key={j} className="it" onClick={()=>{changeDraft({pick:j});ask(null);alternatives(false)}}><b>{x.k}</b>{ds.edits?.[j]??x.x}</button>)}</div>}</>
 }

 const profile=drawer?.profile?book[drawer.profile]:undefined;
 const weekly=preview?rows:rows.filter(m=>history[m.id].some(r=>Date.now()-r.at<7*86400000));
 const mine=c?.mines[0];
 const ready=preview||device;
 const target=history[removing]?.slice(-1)[0]?.screen;
 const term=query.toLowerCase().trim();
 const matches=(id:string)=>!term||[book[id].name,book[id].tie,book[id].org,book[id].last].some(v=>v.toLowerCase().includes(term))
   ||book[id].msgs.some(m=>m.x?.toLowerCase().includes(term));
 const needs=waiting.filter(matches);
 const others=Object.keys(book).filter(id=>book[id].follow&&!sent[id]&&matches(id));
 const replied=Object.keys(sent).filter(id=>book[id]&&matches(id));
 const offline=Object.keys(history).filter(id=>!book[id]&&history[id].slice(-1)[0].screen.title.toLowerCase().includes(term));
 const archived=!!offline.length&&<div className="offline-chats">
   <div className="gl">未连接的手机</div>
   {offline.map(id=>{
     const screen=history[id].slice(-1)[0].screen;
     return <div key={id} className="history-row">
       <div className="offline-name">{screen.title}<small>{bridge.appName(screen.package)} · {screen.phoneId}</small></div>
       <RemoveButton name={screen.title} disabled={frozen} onClick={()=>requestRemoval(id)}/>
     </div>
   })}
 </div>;
 const modeOptions=Object.entries(replyModes).map(([value,label])=><option value={value} key={value}>{label}</option>);
 return <section className="space-layout business" ref={root}>
 <header className="space-header">
   <div className="space-heading"><h1>商务对接</h1></div>
   <nav className="space-nav" aria-label="商务空间导航">
     <button disabled={frozen} aria-current={panel==="chat"?"page":undefined} onClick={()=>switchPanel("chat")}>会话{!!waiting.length&&<span className="space-count">{waiting.length}</span>}</button>
     <button disabled={frozen} aria-current={panel==="map"?"page":undefined} onClick={()=>switchPanel("map")}>客户</button>
     <button disabled={frozen} aria-current={panel==="today"?"page":undefined} onClick={()=>switchPanel("today")}>跟进日程</button>
   </nav>
   <div className="space-extras">
     <span className="space-scope">{preview?"2 部手机 · 2 个工作微信":devices.length+" 部手机 · "+new Set(rows.map(r=>book[r.id].screen?.package)).size+" 个聊天应用"}</span>
     {!preview&&panel==="chat"&&<label className="reply-mode default-mode">默认回复
       <select aria-label="默认回复方式" disabled={frozen||!!hosting||!!ds.pending} value={defaultMode} onChange={e=>chooseMode(e.target.value as ReplyMode,true)}>
         {modeOptions}
       </select>
     </label>}
   </div>
 </header>
 {!ready?<div className="empty"><h2>接入第一部手机</h2><p>接管手机，打开聊天应用，读取当前会话。</p><button className="btn pri" onClick={bridge.addPhone}>接入手机</button>{archived}</div>:panel==="today"?<Agenda {...{book,rows,waiting,sent,open,map,preview}}
   profile={viewProfile} weekly={weekly.length} dates={preview?{}:Object.fromEntries(rows.map(m=>[m.id,preferences[m.id]?.followUp]))}
   draft={id=>drafts[id]?.pending?"":drafts[id]?.edits?.[0]??drafts[id]?.model??""}
   review={()=>draw({review:true})} discuss={id=>insights?.discuss("",book[id].name+" · "+book[id].tie+" · "+book[id].org+" · 回复思路",book[id].last)}/>:panel==="map"?
 <CustomerMap {...{rows,book,waiting,open,prepare}} profile={viewProfile} selected={mapSel} select={setMap}/>:
 <div className="pane chat-pane on">
 <div className="clist">
 {!preview&&<div className="chat-search"><input aria-label="搜索历史会话" type="search" placeholder="搜索会话或消息" value={query} onChange={e=>search(e.target.value)}/></div>}
 {!!term&&!needs.length&&!others.length&&!replied.length&&!offline.length&&<div className="gl">没有匹配的会话</div>}
 {!!needs.length&&<div className="gl"><span className="pd or"/>等你回 · {needs.length}</div>}
 {needs.map(item)}
 {(preview||!!others.length)&&<div className="gl">{preview?"跟进时机到了":"其他会话"}</div>}
 {others.map(item)}
 {preview&&["zhao","he","qian"].map((id,i)=>{const m=rows.find(m=>m.id===id)!;return !book[id]&&<button key={id} disabled={frozen} className="citem dim" onClick={()=>map(id)}><Avatar p={m}/><div style={{minWidth:0}}><div className="r1">{m.name}</div><div className="r2">{m.note}</div><Tag tag={["am",["对方逾期","3 天没回","该复购了"][i]]}/></div></button>})}
 {!!replied.length&&<div className="gl">已回 · 等他回</div>}{replied.map(item)}
 {archived}
 <div className="gl">{preview?"按 价值 × 紧急 排序 · ":""}共 {rows.length} 个人在推进</div>
 {!preview&&!!Object.keys(history).length&&<button className="btn gh sm" disabled={frozen} onClick={()=>{
   if(!window.confirm("清除本机保存的商务会话记录、跟进日期、阶段目的、语气设置和草稿，并暂停同步？"))return;
   stop();invalidateModel();readSeq.current++;pinned.current=null;liveRef.current=null;setActive("");setSyncError("");
   ignore("");search("");excluded.clear();localStorage.removeItem(excludedKey);
   pause(true);storeHistory({});setPreferences({});localStorage.removeItem(preferenceKey);localStorage.setItem(pauseKey,"1");select("");update({sent:{},drafts:{},extra:{}});reset()
 }}>清除本机记录</button>}
 </div>
 <div className="pcol">
 {preview&&tie?<><div className="ptop"><span className="rg cn">国内</span><b>手机 {tie.ph}</b> · {tie.n}「{tie.acc}」</div>
 <Phone key={cur} c={c} sent={sent[cur]} time={clock()} marks={marks} input={input} typing={busy==="typing"} manual={manual} edit={type} send={()=>finish(input.trim(),true)} toggle={()=>take(!manual)}/></>:<>
 <div className="ptop source"><span>当前手机</span>
 {devices.length===1?<b>{device.name}</b>:<select aria-label="选择手机" value={device.id} disabled={frozen} onChange={e=>{
   if(!canLeave())return;
   readSeq.current++;loading(!paused);pinned.current=null;liveRef.current=null;ignore("");phone(e.target.value);select("");setActive("");setSyncError("");reset()
 }}>{devices.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select>}
 <span className="lbl">{book[active]?.org}</span></div>
 <div className="mirror-content" inert={!!progress}>{bridge.mirror(device.id)}</div>
 <div className="syncbar">{progress?<div className="phone-progress" role="status" title={progress}>
   <span>{progress}</span><small>请勿操作手机</small><progress aria-label={progress}/>
 </div>:<><span className={active&&active===cur?"pd":"pd or"}/>{paused?"同步已暂停":syncError?"同步未完成":ignored?"当前会话未收录":active&&active===cur?"已自动同步":"等待进入会话"}<button className="btn gh sm" disabled={frozen} onClick={read}>{paused?"恢复同步":"立即同步"}</button></>}</div></>}
 </div>
 <div className="assist" key={cur}>
 {!progress&&syncError&&<div role="status" className="note">{syncError}</div>}
 {!progress&&c?.screen&&active!==cur&&<button className="btn sm" onClick={()=>open(cur)}>重新进入会话</button>}
 {!progress&&syncError&&pinned.current?.reason==="open"&&<button className="btn gh sm" disabled={frozen} onClick={()=>syncNow("",true)}>改看手机当前会话</button>}
 {ignored?<div className="ignored-chat"><h2>此会话已停止收录</h2><p>Loop 不会保存这段聊天或为它起草。切换到其他会话后照常同步。</p>
   <button className="btn sm" disabled={frozen} onClick={()=>syncNow(ignored)}>重新收录</button></div>
 :!c?<><h2>{paused?"已清除本机记录":"打开要回复的会话"}</h2><div className="play">{paused?"点击「恢复同步」后，Loop 会重新读取当前手机会话。":"请在手机上打开具体的文字聊天，Loop 会自动同步可识别的会话。"}</div><p className="sec">只读取当前屏幕可见的文字。每个会话在本机保留最近 9 个读屏日的记录，可随时清除。</p></>:<>
 <div className="ahd"><Avatar p={c} size={40} tie={preview}/><div><h2>{c.name} <span className="lbl">{c.org}</span></h2><div className="sub">{c.summary??summaries[cur]}</div></div>
 <button className="btn gh sm more" onClick={()=>viewProfile(cur)}>看档案 →</button></div>
 {c.screen&&!hosting&&<div className="chat-mode-line">
   <label className="reply-mode">本会话
     <select aria-label="本会话回复方式" value={prefs.mode??""} disabled={frozen||!!ds.pending||!!conflict} onChange={e=>chooseMode((e.target.value||undefined) as ReplyMode|undefined)}>
       <option value="">跟随默认 · {replyModes[defaultMode]}</option>{modeOptions}
     </select>
   </label>
   <span>{switching?"正在核对手机，可先写草稿":!liveReady?"尚未核对手机":ds.edits?"保留你的编辑":decision.hint}</span>
 </div>}
 {c.screen&&<Direction prefs={prefs} estimated={c.stage??0} disabled={!liveReady||frozen||!!hosting||!!ds.pending||!!conflict} onApply={applyPreferences} willDraft={willDraft}/>}
 {c.screen&&prefs.personal&&<div className="style-cues">{ds.source?.style??(ds.source?"日常对话样本还不够，先沿用当前会话的语气。":"只参考日常对话的表达特点，不引用原话。")}</div>}
 {hostingControls()}
 <div className="hint3"><div className="ln"><span className="k">{c.screen?(active===cur?"当前上下文":busy==="open"?"正在进入":"等待同步"):"在想"}</span><span><Evidence value={[c.intent.t,c.intent.ev]} show={show}/></span></div>
 {mine&&<div className="ln"><span className="k">别踩</span><span><Evidence value={[mine[0]+"："+mine[1],mine[2]]} show={show}/></span></div>}
 <div className="ln"><span className="k">记得</span><span><Evidence value={c.reminder??reminders[cur]} show={show}/></span></div></div>
 {c.screen&&!drawer&&<Excerpts contact={c} ids={marks} close={()=>mark([])}/>}
 {!progress&&!syncError&&notice&&<div role="status" className="note">{notice}</div>}
 {writeError&&<div role="alert" className="note rd">{writeError}</div>}
 <div className="reply">{reply()}</div></>}
 </div></div>}
 <aside className={"biz-drawer"+(drawer?" on":"")+(drawer?.review?" wide":"")} aria-hidden={!drawer} inert={!drawer}>
 <div className="dhd">{profile?profile.name+" 的档案":preview?"每周复盘 · 11 月 23 日 – 29 日":"每周复盘"}<button className="btn gh sm x" onClick={closeDrawer}>关闭 <span className="kbd">Esc</span></button></div>
 {profile?.screen&&<Excerpts contact={profile} ids={marks} close={()=>mark([])}/>}
 <div className="dbd" key={drawer?.profile??String(drawer?.review)}>
 {profile&&drawer?.profile&&<Profile c={profile} followUp={preferences[drawer.profile]?.followUp}
   schedule={date=>savePreferences(drawer.profile!,{...preferences[drawer.profile!],followUp:date||undefined})}
   show={ids=>{if(preview&&(panel!=="chat"||drawer.profile!==cur))open(drawer.profile!);show(ids)}}
   count={profile.screen?profile.msgs.length:profile.msgs.filter(m=>m.f!=="sys").length+(sent[drawer.profile]?1:0)}/>}
 {drawer?.review&&<Review preview={preview} rows={weekly} quote={quote}/>}</div></aside>
 {target&&<RemoveDialog screen={target} source={(book[removing]?.tie??target.phoneId)+" · "+bridge.appName(target.package)}
   remove={()=>removeChat(removing)} close={()=>remove("")}/>}
 </section>
}
