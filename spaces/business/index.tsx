import {useEffect,useMemo,useRef,useState} from "react";
import type {ConversationScreen,SpaceProps} from "../sdk";
import {contacts,customers,reminders,summaries,TIES,STAGES,type Contact,type Customer} from "./data";
import {commitment,payment,conversationId,record,liveContact,type History} from "./live";
import {Avatar,Tag,Evidence,type Sent} from "./common";
import {Agenda,Review} from "./Agenda";
import {CustomerMap} from "./CustomerMap";
import {Profile} from "./Profile";
import {Phone} from "./Phone";
import "./style.css";

type Panel="chat"|"map"|"today";
type DraftState={pick?:number;edits?:Record<number,string>;generated?:boolean;placed?:string;pending?:string;model?:string;previous?:string;fallback?:boolean};
type Bridge=NonNullable<SpaceProps["conversation"]>;
type Props=SpaceProps & {bridge:Bridge};
const storage="loop.business.captures.v1";
function validCapture(screen:ConversationScreen){
 const title=screen.title.trim();
 return title.length>1&&!/^(?:我的|对方)?资料卡$/.test(title)&&!/^\d{1,3}(?::\d{2})?$/.test(title);
}
function load():History{
 try{
   const raw=JSON.parse(localStorage.getItem(storage)??"{}")??{};
   return Object.fromEntries(Object.entries(raw).map(([id,rows])=>[
     id,(rows as History[string]).filter(row=>validCapture(row.screen))
   ]).filter(([,rows])=>rows.length)) as History;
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

export default function Business(props:SpaceProps){
 if(!props.conversation)return <div className="page">请更新桌面端以使用商务空间。</div>;
 return <Workspace {...props} bridge={props.conversation}/>;
}

// Keep unfinished work when navigating to another Loop page. Never resume an in-flight send.
let workspace:{sent:Sent;drafts:Record<string,DraftState>;extra:Record<string,Contact>}={sent:{},drafts:{},extra:{}};
function Workspace({bridge,assistant,devices=[],tab,manifest,badge,toast,insights}:Props){
 const preview=bridge.preview;
 const [history,save]=useState<History>(()=>preview?{}:load());
 const [state,update]=useState(workspace);
 useEffect(()=>{workspace=state},[state]);
 const {sent,drafts,extra}=state;
 const {book,rows}=useMemo(()=>{
   if(preview)return {book:{...contacts,...extra},rows:customers};
   const book:Record<string,Contact>={},rows:Customer[]=[];
   for(const [id,records] of Object.entries(history).sort((a,b)=>b[1][b[1].length-1].at-a[1][a[1].length-1].at)){
     const s=records[records.length-1].screen;
     const p=devices.find(p=>p.id===s.phoneId);
     if(!p)continue;
     const [contact,customer]=liveContact(records,bridge.appName(s.package),p.name);
     contact.avatarStyle=customer.avatarStyle=bridge.defaultAvatarStyle?.(id);
     book[id]=contact;rows.push(customer);
   }
   return {book,rows};
 },[preview,history,devices,extra,bridge]);
 const [panel,setPanel]=useState<Panel>(tab==="today"||tab==="map"?tab:"chat");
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
 const [busy,setBusy]=useState<"read"|"generate"|"typing"|"write"|null>(null);
 const [manual,take]=useState(false);
 const [input,type]=useState("");
 const [notice,note]=useState("");
 const [syncError,setSyncError]=useState("");
 const [modelBusy,generating]=useState("");
 const modelSeq=useRef(0);
 const readSeq=useRef(0);
 const readReady=useRef(new Set<string>());
 const opening=useRef("");
 const openFailed=useRef(new Set<string>());
 const pinned=useRef("");
 const timer=useRef(0);
 const historyRef=useRef(history);
 const busyRef=useRef(busy);
 const curRef=useRef(cur);
 historyRef.current=history;
 busyRef.current=busy;
 curRef.current=cur;
 const root=useRef<HTMLElement>(null);
 const c=book[cur],ds=drafts[cur]??{};
 const choices=ds.generated&&c?.noDraft?[c.noDraft.gen]:c?.drafts??[];
 const i=ds.pick??Math.max(0,choices.findIndex(x=>x.rec)),d=choices[i];
 const tail=c?.screen?.lines.slice(-1)[0];
 const answered=tail?.side==="me"&&!ds.model&&!ds.edits;
 const text=ds.edits?.[i]??ds.model??(answered?"":d?.x??"");
 const contextKey=JSON.stringify([cur,tail?.text,tail?.side]);
 const waiting=Object.keys(book).filter(id=>book[id].wait&&!sent[id]);
 const clock=()=> "09:"+String(42+Object.keys(sent).length);
 const tie=preview&&c?TIES[c.tie as keyof typeof TIES]:null;
 const sender=tie?.n??device?.name;
 const level=d?.lv===3||payment.test(text)?3:d?.lv===2||commitment.test(text)?2:1;
 const [active,setActive]=useState("");
 const liveReady=preview||!c?.screen||active===cur&&!syncError;
 const frozen=!!busy;
 useEffect(()=>{badge?.(waiting.length)},[waiting.length]);
 useEffect(()=>()=>{clearTimeout(timer.current);readSeq.current++;modelSeq.current++},[]);
 useEffect(()=>{if(marks.length){const t=setTimeout(()=>mark([]),2400);return ()=>clearTimeout(t)}},[marks]);
 function changeDraft(part:DraftState){
   update(s=>({...s,drafts:{...s.drafts,[cur]:{...s.drafts[cur],...part}}}));
 }
 function reset(){
   ask(null);alternatives(false);take(false);type("");mark([]);draw(null);note("");
 }
 function startOpen(id:string,screen:ConversationScreen){
   if(preview||opening.current===id||openFailed.current.has(id))return;
   opening.current=id;
   note("正在打开"+bridge.appName(screen.package)+"并进入「"+screen.title+"」…");
   void bridge.open(screen).then(()=>{
     if(opening.current===id){
       opening.current="";
       note("");
       void sync(screen.phoneId,true);
     }
   }).catch(e=>{
     if(opening.current===id)opening.current="";
     openFailed.current.add(id);
     note("无法进入「"+screen.title+"」："+String(e));
   });
 }
 function open(id:string){
   if(frozen)return;
   openFailed.current.delete(id);
   reset();select(id);setPanel("chat");type(drafts[id]?.placed??"");
   if(book[id]?.screen){
     if(id===cur&&panel==="chat"&&active===id){pinned.current=id;void sync(book[id].screen!.phoneId);return}
     pinned.current=id;curRef.current=id;readSeq.current++;
     setSyncError("");phone(book[id].screen!.phoneId);
     startOpen(id,book[id].screen!);
   }
 }
 function switchPanel(p:Panel){
   if(frozen)return;
   ask(null);draw(null);setPanel(p);
 }
 function map(id:string){if(id)setMap(id);switchPanel("map")}
 function show(ids:string[]){mark([...ids]);if(!preview)draw(null)}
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
 function invalidateModel(){
   modelSeq.current++;
   generating("");
 }
 function suggest(screen:ConversationScreen,previous?:string){
   const id=conversationId(screen);
   if(!assistant)return;
   const seq=++modelSeq.current;
   generating(id);
   void assistant.draftReply(screen,previous).then(value=>{
     if(seq!==modelSeq.current||curRef.current!==id)return;
     const answer=value.trim().replace(/[\r\n]+/g," ");
     if(!answer||answer===previous?.trim())throw Error("重复草稿");
     changeDraft({model:answer,fallback:false});
   }).catch(()=>{
     if(seq===modelSeq.current)changeDraft({fallback:true});
   }).finally(()=>{if(seq===modelSeq.current)generating("")});
 }
 // Keep the model response scoped to one visible conversation and one turn.
 useEffect(()=>{
   if(!c?.screen||active!==cur||panel!=="chat")return;
   if(tail?.side!=="me"&&!ds.model&&!ds.edits&&!ds.fallback&&!ds.previous&&(!c.noDraft||ds.generated)){
     suggest(c.screen);
   }
   return invalidateModel;
 },[contextKey,active,panel,ds.generated]);
 function rethink(){
   if(!c.screen){alternatives(!alt);return}
   invalidateModel();ask(null);note("");
   const previous=text.trim();
   const replacement=[...choices.map(v=>v.x),ds.previous,"方便说一下，您希望我先确认哪一项？"]
     .find(x=>x&&x!==previous)!;
   changeDraft({previous,edits:undefined,model:replacement,fallback:true});
   suggest(c.screen,previous);
 }
 function applyScreen(screen:ConversationScreen,choose=false){
   const id=conversationId(screen);
   const before=historyRef.current,records=before[id],prev=records?.[records.length-1];
   const oldTail=prev?.screen.lines.slice(-1)[0],last=screen.lines.slice(-1)[0];
   const changed=last.text!==oldTail?.text||last.side!==oldTail.side;
   if(!prev||JSON.stringify(prev.screen.lines)!==JSON.stringify(screen.lines)){
     storeHistory(record(before,screen));
   }else if(prev.screen.focused!==screen.focused||prev.screen.empty!==screen.empty){
     const next={...before,[id]:[...records.slice(0,-1),{...prev,screen}]};
     historyRef.current=next;save(next);
   }
   setSyncError("");setActive(id);
   if(id===curRef.current)note("");
   if(id!==curRef.current)ask(null);
   if(choose||pinned.current===id)pinned.current="";
   if(!pinned.current&&curRef.current!==id){
     reset();select(id);curRef.current=id;
   }
   if(changed){
     const echoed=last.side==="me"&&last.text===drafts[id]?.pending;
     update(s=>{
       const old=s.drafts[id];
       const edited=old?.edits?.[old.pick??0];
       const draft=echoed||edited===undefined?{}:{edits:{0:edited},generated:old.generated};
       return {...s,drafts:{...s.drafts,[id]:draft}};
     });
     if(curRef.current===id){
       invalidateModel();ask(null);alternatives(false);
       if(echoed)note("投屏中已看到这条回复。");
       else if(prev)note("会话有新消息，请核对回复后再发送。");
     }
   }
 }
 async function sync(id:string,choose=false){
   const seq=++readSeq.current;
   try{
     const screen=await bridge.read(id);
     if(seq!==readSeq.current)return;
     readReady.current.add(id);
     if(!screen){
       setActive("");setSyncError("");ask(null);
       if(c?.screen&&curRef.current===cur&&!opening.current){
         window.setTimeout(()=>{
           if(curRef.current===cur&&!opening.current&&!openFailed.current.has(cur))startOpen(cur,c.screen!);
         },1200);
       }
       return;
     }
     if(screen.phoneId!==id)return;
     applyScreen(screen,choose);
   }catch(e){
     if(seq!==readSeq.current)return;
     setSyncError(String(e));setActive("");
   }
 }
 async function read(){
   if(!device||frozen)return;
   setBusy("read");note("");
   try{await sync(device.id,true)}finally{setBusy(null)}
 }
 useEffect(()=>{
   if(preview||!device?.id||panel!=="chat")return;
   let running=false;
   const poll=async()=>{
     if(running||busyRef.current||document.hidden)return;
     running=true;
     try{await sync(device.id)}finally{running=false}
   };
   void poll();
   const id=window.setInterval(poll,4000);
   return()=>{readSeq.current++;window.clearInterval(id)};
 },[preview,device?.id,panel,cur,ds.pending]);
 useEffect(()=>{
   if(preview||panel!=="chat"||!device?.id||!readReady.current.has(device.id)||!c?.screen||active===cur||opening.current===cur||openFailed.current.has(cur))return;
   startOpen(cur,c.screen);
 },[preview,panel,cur,active,device?.id]);
 function finish(x:string,custom=false){
   const edited=x!==d?.x;
   const t="09:"+String(43+Object.keys(sent).length);
   const liveDraft=c?.screen?{pending:x,edits:{[i]:x}}:{};
   update(s=>({...s,sent:{...s.sent,[cur]:{x,t,edited,prom:!custom&&(!edited||commitment.test(x))?d?.prom:undefined}},drafts:{...s.drafts,[cur]:{...s.drafts[cur],...liveDraft}}}));
   take(false);type("");ask(null);setBusy(null);toast("已从"+sender+" 发给"+c.name);
 }
 function cancel(){
   clearTimeout(timer.current);setBusy(null);type("");toast("已取消，没有发出");
 }
 async function begin(place=false){
   const x=text.trim();
   if(!x||frozen||busyRef.current||sent[cur]||ds.pending)return;
   ask(null);alternatives(false);
   if(c.screen){
     if(c.screen.phoneId!==device?.id){note("该会话的手机已断开，请检查连接。");return}
     // The native write performs a fresh read before any action, even after a
     // failed poll. A background read must never unlock or replace this draft.
     readSeq.current++;invalidateModel();busyRef.current="write";
     setBusy("write");note("");
     pinned.current=cur;
     try{
       const result=await bridge.write(c.screen,x,!place&&level!==3);
       if(result==="tapped"){
         finish(x);
       }else note("已放进手机输入框，请在投屏中核对并亲自发送。");
     }catch(e){
       const error=String(e);
       void sync(device.id).finally(()=>note(error));
     }
     finally{
       busyRef.current=null;setBusy(null);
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
 function send(){
   if(!d||!text.trim()||frozen||manual||sent[cur]||ds.placed||ds.pending)return;
   if(c.screen&&(active!==cur||syncError)){
     ask(null);note(active!==cur?"手机还没有进入这个会话，正在自动切换，请稍候。":syncError);
     return
   }
   invalidateModel();note("");
   if(c.screen&&/[\r\n]/.test(text.trim())){
     note("手机发送仅支持单行，请删除换行后再发送。");return
   }
   if(level===3){ask("manual");return}
   void begin();
 }
 useEffect(()=>{
   function key(e:KeyboardEvent){
     if(e.defaultPrevented||e.isComposing||e.repeat)return;
     if(document.activeElement!==document.body&&!root.current?.contains(document.activeElement))return;
     if(e.key==="Escape"){if(drawer)draw(null);else ask(null)}
     if(!drawer&&panel==="chat"&&(e.ctrlKey||e.metaKey)&&e.key==="Enter"&&level!==3&&d){e.preventDefault();send()}
   }
   window.addEventListener("keydown",key);return ()=>window.removeEventListener("keydown",key);
 });
 function item(id:string){
   const v=book[id],s=sent[id],w=waiting.includes(id);
   return <button key={id} className={"citem"+(cur===id?" on":"")+(s?" dim":"")} disabled={frozen} onClick={()=>open(id)}>
    {w&&<span className="nd"/>}<Avatar p={v} tie={preview}/>
    <div style={{minWidth:0}}><div className="r1">{v.name}<span className="tm">{w?v.wait:s?.t}</span></div>
    <div className="r2">{s?"你："+s.x:v.last}</div>
    <div className="r3">{s?<Tag tag={["gr","等他回"]}/>:<Tag tag={v.status}/>}{v.follow&&!s&&<Tag tag={["am",v.follow]}/>}{v.screen&&<span className="lbl">{v.org} · {v.tie}</span>}</div></div>
   </button>
 }
 function reply(){
   const s=sent[cur];
   if(s)return <><div className="lb2">已回复</div><div className="done">✓ {s.t} 从{sender} 发出<div>{s.edited?"你改过的地方我记住了，下次会更像你。":""}{s.prom&&"「"+s.prom+"」我记下了，到时提醒你。"}一直没回的话，我会备好跟进。</div></div></>;
   if(ds.pending)return <div className="note">已点击发送，正在核对投屏。暂未看到这条回复，请勿重复发送。
    <div className="acts"><button className="btn sm" disabled={frozen} onClick={()=>{changeDraft({pending:undefined});note("请核对投屏，确认消息没有发出后再重试。")}}>已核对，继续编辑</button></div></div>;
   if(manual)return <div className="note">已接管手机，请在手机输入框编辑并按发送。<div className="acts"><button className="btn sm" onClick={()=>take(false)}>交还给 Loop</button></div></div>;
   if(c.noDraft&&!ds.generated&&tail?.side!=="me")return <><div className="lb2">对方有情绪，这条我只给要点，措辞你来定</div>
    <ol className="pts">{c.noDraft.pts.map(p=><li key={p}>{p}</li>)}</ol>
    <div className="acts"><button className="btn pri lg" disabled={frozen} onClick={()=>{setBusy("generate");timer.current=window.setTimeout(()=>{changeDraft({generated:true});setBusy(null)},700)}}>{busy==="generate"?"正在按要点写…":"按要点写一条"}</button>
    <button className="btn gh" disabled={frozen} onClick={()=>preview?take(true):changeDraft({generated:true,edits:{0:""}})}>我自己写</button></div></>;
   if(!d)return null;
   return <><div className="lb2">{c.screen?(modelBusy===cur?"Loop 正在起草…":answered?"已回复 · 等对方回复":ds.edits?"已编辑":ds.model&&!ds.fallback?"Loop 模型草稿":"本地草稿"):"Loop 帮你备好了"+(choices.length>1?" · "+d.k:"")}</div>
    <textarea aria-label="回复草稿" rows={3} placeholder={answered?"可以继续补充…":"输入回复…"} value={text} readOnly={frozen||!!ds.placed} onChange={e=>{invalidateModel();ask(null);changeDraft({edits:{...ds.edits,[i]:e.target.value}})}}/>
    {!answered&&<div className="why2">{c.screen&&ds.fallback&&!modelBusy&&!ds.edits?"模型未返回新内容，当前为本地草稿。":c.screen&&ds.model&&!ds.fallback?"根据当前会话生成，请核对内容。":d.why}</div>}
    {busy==="typing"||busy==="write"?<div className="acts"><span className="pd"/>正在手机上输入…{preview&&<button className="btn gh sm" onClick={cancel}>取消</button>}</div>:
    prompt==="confirm"?<div className="note">{text!==d.x?"内容已修改，请核实收件人、金额和承诺。":d.cf}{c.screen&&<><div>{device?.name} · {c.org} · {c.name}</div><div>发送前请核对应用、联系人和正文。</div></>}<div className="acts"><button className="btn pri sm" onClick={send}>确认发出</button><button className="btn gh sm" onClick={()=>ask(null)}>再改改</button></div></div>:
    ds.placed?<div className="note rd">已放进手机输入框，你在手机上按发送就行。<div className="acts"><button className="btn or sm" onClick={()=>take(true)}>接管手机</button></div></div>:
    prompt==="manual"?<div className="note rd">{d.lk??"涉及款项，请在手机上自己按发送。"}<div className="acts"><button className="btn sm" onClick={()=>begin(true)}>放进手机输入框</button><button className="btn gh sm" onClick={()=>ask(null)}>算了</button></div></div>:
    <div className="acts"><button className="btn pri lg" disabled={!text.trim()||frozen||!liveReady} onClick={send}>发送 <span className="kbd">Ctrl ↵</span></button>
    {(choices.length>1||c.screen)&&<button className="btn gh" disabled={frozen} onClick={rethink}>{answered?"帮我补充":alt?"收起":"换个思路"}</button>}
    {c.screen&&ds.previous&&<button className="btn gh sm" onClick={()=>{invalidateModel();changeDraft({previous:undefined,model:undefined,edits:{[i]:ds.previous!}})}}>恢复上一稿</button>}<span className="from">从{sender} 发</span></div>}
    {alt&&!frozen&&<div className="alt">{choices.map((x,j)=>j!==i&&<button key={j} className="it" onClick={()=>{changeDraft({pick:j});ask(null);alternatives(false)}}><b>{x.k}</b>{ds.edits?.[j]??x.x}</button>)}</div>}</>
 }

 const profile=drawer?.profile?book[drawer.profile]:undefined;
 const mine=c?.mines[0];
 const ready=preview||device;
 return <section className="business" ref={root}>
 <div className="bhead"><h1><span className="symbol"><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d={manifest.iconPath}/></svg></span>商务对接</h1>
 <div className="seg"><button disabled={frozen} className={panel==="chat"?"on":""} onClick={()=>switchPanel("chat")}>会话 {!!waiting.length&&<span className="n">{waiting.length}</span>}</button><button disabled={frozen} className={panel==="map"?"on":""} onClick={()=>switchPanel("map")}>客户</button></div>
 <div className="home"><span>{preview?"2 部手机 · 2 个工作微信":devices.length+" 部手机 · "+new Set(rows.map(r=>book[r.id].screen?.package)).size+" 个聊天应用"}</span>
 <button disabled={frozen} className={"btn sm "+(panel==="today"?"pri":"gh")} onClick={()=>switchPanel("today")}>今天</button></div></div>
 {!ready?<div className="empty"><h2>接入第一部手机</h2><p>接管手机，打开聊天应用，读取当前会话。</p><button className="btn pri" onClick={bridge.addPhone}>接入手机</button></div>:panel==="today"?<Agenda {...{book,rows,waiting,sent,open,map,preview}} review={()=>draw({review:true})} discuss={id=>insights?.discuss("",book[id].name+" · 回复思路",book[id].last)}/>:panel==="map"?
 <CustomerMap {...{rows,book,waiting,open,prepare}} profile={id=>draw({profile:id})} selected={mapSel} select={setMap}/>:
 <div className="pane chat-pane on">
 <div className="clist">
 {!!waiting.length&&<div className="gl"><span className="pd or"/>等你回 · {waiting.length}</div>}
 {waiting.map(item)}
 {(preview||Object.keys(book).some(k=>book[k].follow&&!sent[k]))&&<div className="gl">{preview?"跟进时机到了":"等对方回复"}</div>}
 {Object.keys(book).filter(k=>book[k].follow&&!sent[k]).map(item)}
 {preview&&["zhao","he","qian"].map((id,i)=>{const m=rows.find(m=>m.id===id)!;return !book[id]&&<button key={id} disabled={frozen} className="citem dim" onClick={()=>map(id)}><Avatar p={m}/><div style={{minWidth:0}}><div className="r1">{m.name}</div><div className="r2">{m.note}</div><Tag tag={["am",["对方逾期","3 天没回","该复购了"][i]]}/></div></button>})}
 {Object.keys(sent).length>0&&<div className="gl">已回 · 等他回</div>}{Object.keys(sent).filter(k=>book[k]).map(item)}
 <div className="gl">{preview?"按 价值 × 紧急 排序 · ":""}共 {rows.length} 个人在推进</div>
 {!preview&&!!rows.length&&<button className="btn gh sm" disabled={frozen} onClick={()=>{if(window.confirm("清除本机保存的商务会话记录和草稿？")){invalidateModel();readSeq.current++;pinned.current="";setActive("");storeHistory({});select("");update({sent:{},drafts:{},extra:{}});reset()}}}>清除本机记录</button>}
 </div>
 <div className="pcol">
 {preview&&tie?<><div className="ptop"><span className="rg cn">国内</span><b>手机 {tie.ph}</b> · {tie.n}「{tie.acc}」</div>
 <Phone key={cur} c={c} sent={sent[cur]} time={clock()} marks={marks} input={input} typing={busy==="typing"} manual={manual} edit={type} send={()=>finish(input.trim(),true)} toggle={()=>take(!manual)}/></>:<>
 <div className="ptop source"><span>当前手机</span>
 {devices.length===1?<b>{device.name}</b>:<select aria-label="选择手机" value={device.id} disabled={frozen} onChange={e=>{
   readSeq.current++;pinned.current="";phone(e.target.value);select("");setActive("");setSyncError("");reset()
 }}>{devices.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select>}
 <span className="lbl">{book[active]?.org}</span></div>
 {bridge.mirror(device.id)}
 <div className="syncbar"><span className={active===cur?"pd":"pd or"}/>{syncError?"同步未完成":active===cur?"已自动同步":opening.current?"正在进入会话":"正在同步…"}<button className="btn gh sm" disabled={frozen} onClick={read}>{busy==="read"?"同步中…":"立即同步"}</button></div></>}
 </div>
 <div className="assist" key={cur}>
 {!notice&&syncError&&<div role="status" className="note">{syncError}</div>}
 {!c?<><h2>打开要回复的会话</h2><div className="play">在手机上打开任意聊天应用中的对话，Loop 会自动同步当前会话。</div><p className="sec">只读取当前屏幕可见的文字。每个会话在本机保留最近 9 个读屏日的记录，可随时清除。</p></>:<>
 <div className="ahd"><Avatar p={c} size={40} tie={preview}/><div><h2>{c.name} <span className="lbl">{c.org}</span></h2><div className="sub">{c.summary??summaries[cur]}</div></div>
 <button className="btn gh sm more" onClick={()=>draw({profile:cur})}>看档案 →</button></div>
 <div className="hint3"><div className="ln"><span className="k">{c.screen?(active===cur?"当前上下文":opening.current?"正在进入":"等待同步"):"在想"}</span><span><Evidence value={[c.intent.t,c.intent.ev]} show={show}/></span></div>
 {mine&&<div className="ln"><span className="k">别踩</span><span><Evidence value={[mine[0]+"："+mine[1],mine[2]]} show={show}/></span></div>}
 <div className="ln"><span className="k">记得</span><span><Evidence value={c.reminder??reminders[cur]} show={show}/></span></div></div>
 {c.screen&&active&&active!==cur&&<div className="note">正在把手机切到「{c.name}」，当前手机仍显示「{book[active]?.name}」。</div>}
 {notice&&<div role="status" className="note">{notice}</div>}
 <div className="reply">{reply()}</div></>}
 </div></div>}
 <aside className={"biz-drawer"+(drawer?" on":"")+(drawer?.review?" wide":"")} aria-hidden={!drawer} inert={!drawer}>
 <div className="dhd">{profile?profile.name+" 的档案":preview?"每周复盘 · 11 月 23 日 – 29 日":"每周复盘"}<button className="btn gh sm x" onClick={()=>draw(null)}>关闭 <span className="kbd">Esc</span></button></div>
 <div className="dbd" key={drawer?.profile??String(drawer?.review)}>
 {profile&&<Profile c={profile} show={ids=>{if(panel!=="chat"||drawer?.profile!==cur)open(drawer!.profile!);show(ids)}} count={profile.msgs.filter(m=>m.f!=="sys").length+(sent[drawer!.profile!]?1:0)}/>}
 {drawer?.review&&<Review preview={preview} rows={preview?rows:rows.filter(m=>history[m.id].some(r=>Date.now()-r.at<7*86400000))} quote={quote}/>}</div></aside>
 </section>
}
