import {Changes} from "./live-editor";
import {useEffect,useState,useRef,type ReactNode} from "react";
import {createRoot} from "react-dom/client";
import {current,issues,keys,parseInput,replay,score,split,stats,titles,trainable,xhsGuide,priority,signal,
  type Input,type Label,type Route,type Sample,type Store,type XhsRoute} from "./domain";
import platforms from "../../../src/loop/platforms.json";
import {Diagnostics,Path} from "./paths";
import {recorded} from "./diagnose";
import {Performance,Findings,useReports} from "./quality-view";
import {Assets,RequestPrompts,useAssets} from "./asset-view";
import {LivePanel} from "./trace-view";
import {DiagnosticPanel} from "./diagnostic-view";
import {Lens} from "./lens-view";
import { CloudWorkspace } from "./cloud-view";
import {Issues} from "./issue-view";
import {Skills,type SkillFocus} from "./skill-view";
import {Atlas} from "./atlas";
import {KnowledgeView} from "./knowledge-view";
import {Strategies} from "./strategies";
import {assessments,policy,states,allowsTraining,today} from "./life";

const paths={
  inbox:"M3 4h18v16H3z M3 13h5l2 3h4l2-3h5",
  rounds:"M5 3v12a5 5 0 1 0 5-5H5m14 11V9a5 5 0 1 0-5 5h5",
  data:"M3 6c0-5 18-5 18 0s-18 5-18 0v12c0 5 18 5 18 0V6M3 12c0 5 18 5 18 0",
  add:"M12 4v16M4 12h16",down:"M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",search:"M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0m-2 6 6 6",
  check:"M4 12l5 5L20 6",close:"M6 6l12 12M18 6 6 18",next:"M5 12h14m-6-6 6 6-6 6",clock:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2",
};
function Icon({n}:{n:keyof typeof paths}){return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[n]}/></svg>}
const tabs=["案例抽查","小红书规则历史","样本导出","排查问题","提示词与能力","策略管理","团队统计","纠正建议","排查问题","排查问题","提示词与能力","修改与复测"];
const subtitles=["收集并标注本机回答，查看用户纠正。","这里只记录小红书入口判断规则的离线回放，不会改变运行中的 LOOP。","仅可导出已授权样本。","从已收集的案例查原因、记录处理结果。","查看能力来源和参与记录。","核对重叠的标注范围。","团队汇总数据与本机请求分开统计。","基于已收集的纠正记录自动生成小红书判断建议，仅做离线回放。","本机模型请求 · 按问题定位到具体步骤，再修改和复测。","按任务核对技能选择、工具调用和委派结果。","修改提示词、查看技能或核对工具的调用情况。","查看本机保存的提示词版本，核对下一次请求是否使用了改动。"];
const statusNames={pending:"待审核",accepted:"已审核",excluded:"已跳过"};
const platformName=(id:string)=>platforms.find(p=>p.id===id)?.name||id||"未指定";
const date=(s:string)=>new Date(s).toLocaleString("zh-CN",{hour12:false});
const number=(id:number)=>"#"+String(id).padStart(4,"0");
type Payload={state:Store;revision:number;engine:string;available:boolean};
type Save=(action:unknown,message:string)=>Promise<boolean>;
type Props={s:Store;save:Save;demo:boolean;download:(name:string)=>void};
function Badge({children,tone=""}:{children:ReactNode;tone?:string}){return <span className={"tag "+tone}>{children}</span>}
function Diff({from,to}:{from:string;to:string}){
  return <div className="diff"><p><b>−</b>{from||"无"}</p><p><b>+</b>{to||"无"}</p></div>;
}
function App(){
  const [space,setSpace]=useState(() => {
    const saved=localStorage.getItem("loop-console-space");
    if (saved === "cloud" && ["#skills", "#updates", "#devices", "#trace", "#lens", "#prompts", "#changes", "#work", "#issues", "#atlas", "#phone"].includes(location.hash)) return "local";
    return saved==="demo" || saved==="cloud" ? saved : "local";
  });
  const [feedError,setFeedError]=useState("");
  const busy=useRef(false);
  const [data,setData]=useState<Payload>(),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [phoneTrace,setPhoneTrace]=useState("");
  const [release,setRelease]=useState<{id:string;bundle:string}>();
  const [source,locate]=useState<{run:string;call:number}>(),[asset,openAsset]=useState("");
  const [saved,showSaved]=useState("");
  const [editNumber,setEditNumber]=useState<number>();
  const [fromChange,returnChange]=useState(false);
  const [fromAtlas,returnAtlas]=useState(false);
  useEffect(()=>{
    const notice=(e:Event)=>{showSaved((e as CustomEvent).detail.id);setNotice("已保存 · 下一次匹配请求生效")};
    window.addEventListener("loop-prompt",notice);
    return ()=>window.removeEventListener("loop-prompt",notice);
  },[]);
  const [focus,setFocus]=useState<SkillFocus>()
  const [issue,selectIssue]=useState(0)
  const [notes,setNotes]=useState<Record<number,string>>({})
  const [returnTab,origin]=useState(0)
  const [fromIssue,remember]=useState(false)
  function manage(id:string,context?:string){
    if(!leaveSkill())return
    setNotice("");origin(tab);setFocus({id,context,origin:tab===4?"能力目录":tabs[tab]})
    sessionStorage.removeItem("lib.file")
    showSkills(true);setTab(4);history.replaceState(null,"","#skills")
  }
  function back(){
    if(!leaveSkill())return
    setFocus(undefined);if(returnTab===4)showSkills(false)
    setTab(returnTab);history.replaceState(null,"",returnTab===11?"#changes":returnTab===9?"#trace":returnTab===3?"#issues":returnTab===8?"#lens":"#atlas")
  }
  const skillDirty=useRef(false)
  function leaveSkill(){
    if(skillDirty.current&&!confirm("技能改动尚未保存，确认离开？"))return false
    skillDirty.current=false;return true
  }
  const [skills,showSkills]=useState(["#skills","#updates"].includes(location.hash));
  const [updates,setUpdates]=useState(0);
  useEffect(()=>{
    if(space!=="local"){setUpdates(0);return}
    let active=true;
    const count=()=>request({space,skills:{op:"count"}}).then(x=>{if(active)setUpdates(x.count)}).catch(()=>{});
    void count();const t=setInterval(count,60000);
    return ()=>{active=false;clearInterval(t)}
  },[space,skills]);
  const [phone,setPhone]=useState<string|undefined>(location.hash==="#phone"?"":undefined);
  function phones(id?:string){
    if(!leaveSkill())return;
    if(tab!==8)go(8);
    setPhone(id);
    history.replaceState(null,"",id===undefined?"#lens":"#phone")
  }
  const [device,setDevice]=useState("");
  const [remote,setRemote]=useState(location.hash==="#devices");
  const [tab,setTab]=useState(location.hash==="#prompts"?10:skills||location.hash==="#atlas"?4:location.hash==="#trace"?9:location.hash==="#changes"||location.hash==="#work"?11:["#devices","#issues"].includes(location.hash)?3:8),[modal,setModal]=useState(false),[target,setTarget]=useState(0);
  useEffect(()=>{
    if(space==="cloud")return;
    let live=true;
    request({space}).then(d=>{if(live)setData(d)}).catch(e=>{if(live)setError(e.message)});
    return()=>{live=false};
  },[space]);
  useEffect(()=>{if(notice){const t=setTimeout(()=>setNotice(""),3200);return()=>clearTimeout(t)}},[notice]);
  useEffect(()=>{
    if(space!=="local"||!data?.state.feed?.enabled||modal)return;
    let active=true;
    async function poll(){
      if(busy.current)return;
      try{
        const result=await request({space,poll:true,revision:data?.revision});
        if(!active)return;
        if(!result.unchanged)setData(result);
        setFeedError("");
      }catch(e){if(active)setFeedError((e as Error).message)}
    }
    const timer=setInterval(poll,12000);
    return ()=>{active=false;clearInterval(timer)};
  },[data?.revision,space,modal]);
  async function request(body:unknown){
    const res=await fetch("/api",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const d=await res.json();if(!res.ok)throw Error(d.error||"调试台连接失败");return d;
  }
  const save:Save=async(action,message)=>{
    if(busy.current)return false;
    busy.current=true;
    try{
      const d=await request({space,revision:data?.revision,action});setData(d);setNotice(message);setError("");return true;
    }catch(e){setError(String((e as Error).message));return false;}finally{busy.current=false}
  };
  async function download(name:string){
    try{
      const d=await request({space,revision:data?.revision,exportName:name});
      if(d.state)setData(d);
      const link=document.createElement("a");link.href=URL.createObjectURL(new Blob([d.file],{type:"application/octet-stream"}));
      link.download=name==="guide"?"xhs-guidance.json":"loop-"+name+"-r"+data?.revision+".jsonl";
      link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);setNotice("已生成 "+link.download);
    }catch(e){setError((e as Error).message)}
  }
  const demo=space==="demo";
  const atlasKey = demo ? "demo-atlas" : "local-atlas";
  const [atlasViews, setAtlasViews] = useState<Record<string,boolean>>({});
  const phoneKnowledge = atlasViews[atlasKey] ?? (sessionStorage.getItem(atlasKey) === "phone");
  function openAtlas(phone: boolean) {
    if (!leaveSkill()) return;
    setAtlasViews(views => ({ ...views, [atlasKey]: phone }));
    sessionStorage.setItem(atlasKey, phone ? "phone" : "catalog");
    setFocus(undefined);showSkills(false);go(4);
    history.replaceState(null, "", "#atlas");
  }
  function switchSpace(value:string, nextTab=[3,4,8,9,10,11].includes(tab)?tab:8){
    if(busy.current||value===space||!leaveSkill())return;
    setData(undefined);showSaved("");locate(undefined);setEditNumber(undefined);openAsset("");returnChange(false);setFocus(undefined);setNotice("");selectIssue(0);setNotes({});remember(false);setSpace(value);localStorage.setItem("loop-console-space",value);go(nextTab);if(value==="cloud")history.replaceState(null,"","/");setRelease(undefined);setError("");setFeedError("");
  }
  function go(i:number,id=0){
    if(!leaveSkill())return;
    setPhone(undefined);setPhoneTrace("");
    returnAtlas(tab===4&&!skills&&!phoneKnowledge&&(i===8||i===10));
    if(i!==4)setFocus(undefined);
    if(i!==8)locate(undefined);
    if(i!==10 && i!==11 && i!==8)openAsset("");
    if(i!==8 && i!==10)returnChange(false);
    if(i!==tab)setNotice("");
    if(tab===3&&!remote&&(i===0||i===9))remember(true);else if(i!==9)remember(false);
    history.replaceState(null,"",i===11?"#changes":i===10?"#prompts":i===4?(skills?"#skills":"#atlas"):i===9?"#trace":i===8?"#lens":i===3?(remote?"#devices":"#issues"):"/");
    setTarget(id);setTab(i);
  }
  function browseSkills(show:boolean){
    if(!leaveSkill())return;
    setFocus(undefined);showSkills(show);go(4);history.replaceState(null,"",show?"#skills":"#atlas")
  }
  function diagnose(device:boolean){
    if(!leaveSkill())return;
    setRemote(device);go(3);history.replaceState(null,"",device?"#devices":"#issues")
  }
  function editPrompt(id:string){
    if(!leaveSkill())return;
    returnChange(tab===11);openAsset(id);go(10)
  }
  function verify(id:string){if(!leaveSkill())return;setEditNumber(undefined);openAsset(id);go(11)}
  function inspect(run:string,call:number){returnChange(true);locate({run,call});go(8)}
  function openCloud(id:string,bundle:string){
    if(busy.current)return;
    switchSpace("cloud", 4);
    setRelease({id,bundle});
  }
  function openLens(trace:string){go(8);setPhoneTrace(trace)}
  const [,changeDay]=useState(today);
  useEffect(()=>{const t=setInterval(()=>changeDay(today()),30000);return ()=>clearInterval(t)},[]);
  const s=data?.state;
  const view=s&&assessments(s);
  const reports=useReports(space!=="local");
  const props=s && {s,save,demo,download,verify,local:(id?:string)=>{switchSpace("local");if(id){openAsset(id);go(10)}}};
  const primary=tab===10||tab===4?10:tab===11||tab===1?11:8;
  const {list:assets}=useAssets(space!=="local");
  const extra=[0,...(s?.samples.length?[7]:[]),...(s?.rounds.length?[1]:[]),...(view?.accepted.length?[5]:[]),...(s?.samples.some(x=>x.status==="accepted")?[2]:[]),...(reports.report?.rows.length?[6]:[])];
  return <>
    <header><div className="brand"><svg width="33" height="24" viewBox="0 0 34 24"><path d="M17 12C10-2 2 2 2 12s8 14 15 0S32-1 32 12 24 26 17 12Z" stroke="currentColor" fill="none" strokeWidth="3.5"/></svg>LOOP <span>调试台</span></div>
      {space!=="cloud" && <>
      <nav>{[8,10,11].map(i=><button key={i} aria-current={i===primary} onClick={()=>i===10?editPrompt(""):go(i)}>{tabs[i]}</button>)}</nav>
      <select aria-label="更多工具" value={extra.includes(tab)?tab:""} onChange={e=>go(e.target.value===""?8:Number(e.target.value))}>
        <option value="">更多工具</option>{extra.map(i=><option key={i} value={i}>{tabs[i]}</option>)}
      </select>
      </>}
      <select aria-label="工作区" value={space} onChange={e=>switchSpace(e.target.value)}>
        <option value="demo">示例工作区</option><option value="local">本地工作区</option>
        <option value="cloud">Loop Cloud 工作区</option>
      </select></header>
    {space==="cloud" && <CloudWorkspace target={release} back={()=>switchSpace("local",4)}/>}
    {error&&<button className="toast bad" role="alert" onClick={()=>setError("")}>{error}<Icon n="close"/></button>}
    {notice&&<div role="status" className="toast"><Icon n="check"/>{notice}</div>}
    {s && props && <main>
      <div className="heading"><div><h1>{tabs[tab]}</h1>
        <small>{tab===8&&phone!==undefined&&!demo?"核对手机任务的指令、权限判断和实际回执。":tab===3?(remote?"按设备调取日志，筛选失败步骤后分析和复测。":"选择案例，核对证据，记录措施并复测。") :tab===4&&skills?"测试时先用「停用本机」。永久移除请选「检查依赖与删除」，个人技能在 LOOP 客户端管理。":subtitles[tab]}</small></div>
        <div className="actions">
        {fromAtlas&&(tab===8||tab===10)&&<button onClick={()=>browseSkills(false)}>← 返回能力目录</button>}
        {fromChange&&(tab===8||tab===10)&&<button onClick={()=>go(11)}>← 返回修改记录</button>}
        {!demo&&saved && tab!==11&&!fromChange&&<button onClick={()=>verify(saved)}>查看刚保存的修改 →</button>}
        {tab===0 && <button onClick={()=>setModal(true)}><Icon n="add"/>手动补充</button>}
        {tab===1 && <button onClick={()=>download("guide")}><Icon n="down"/>导出当前 Skill</button>}
        </div></div>
      {primary===10&&<div className="filters lp-tabs">
        <button aria-pressed={tab===10} onClick={()=>editPrompt("")}>提示词</button>
        <button aria-pressed={tab===4&&skills} onClick={()=>browseSkills(true)}>技能管理{updates>0?" · "+updates+" 待看":""}</button>
        <button aria-pressed={tab===4 && !skills && !phoneKnowledge} onClick={()=>openAtlas(false)}>能力目录</button>
        <button aria-pressed={tab===4 && !skills && phoneKnowledge} onClick={()=>openAtlas(true)}>应用知识</button>
      </div>}
      {primary===8&&<div className="filters lp-tabs">
        <button aria-pressed={tab===8&&phone===undefined} onClick={()=>{if(tab===8)phones();else{locate(undefined);go(8)}}}>本机诊断 · Lens</button>
        {!demo&&<button aria-pressed={tab===8&&phone!==undefined} onClick={()=>phones("")}>手机命令</button>}
        <button aria-pressed={tab===9} onClick={()=>go(9)}>实时追踪</button>
        <button aria-pressed={tab===3&&remote} onClick={()=>diagnose(true)}>测试设备</button>
        {(!!s.samples.length||tab===3&&!remote)&&<button aria-pressed={tab===3&&!remote} onClick={()=>diagnose(false)}>案例问题</button>}
      </div>}
      {tab===7&&<section><p>仅回放小红书入口判断规则，无需单独开启。案例收集{demo?"使用示例":s.feed?.enabled?"已开启":"已暂停"} · 已收集 {s.samples.length} 条。审核纠正后这里会自动回放，采纳结果记录在小红书规则历史中。</p>
        <button onClick={()=>go(0)}>查看案例与采集开关</button></section>}
      {tab===3&&!remote&&<div className="row"><button onClick={()=>go(0)}>查看案例与采集开关</button><button onClick={()=>go(8)}>查看本机请求</button></div>}
      {fromIssue&&(tab===0||tab===9)&&<div className="filters"><button onClick={()=>{setRemote(false);go(3);history.replaceState(null,"","#issues")}}>← 返回问题诊断</button></div>}
      {tab===0&&<Source {...props} available={data.available} open={()=>switchSpace("local")} problem={feedError}/>}
      {[0,1,2,7].includes(tab)&&!!view?.conflicts.size&&<button className="link warn" onClick={()=>go(5)}>{view.conflicts.size} 条策略待裁决，查看冲突 →</button>}
      {tab===8 && phoneTrace && <button className="link" onClick={()=>go(4)}>← 返回应用知识</button>}
      {tab===3&&remote&&<DiagnosticPanel key={space} device={device} track={id=>{setDevice(id);go(9)}} demo={demo} open={()=>switchSpace("local")}/>}
      {tab===3&&!remote&&<>
        <Issues key={space} {...props} go={go} selection={issue} select={selectIssue} notes={notes} change={(id,note)=>setNotes(old=>({...old,[id]:note}))} manage={manage} device={()=>{setRemote(true);history.replaceState(null,"","#devices")}}/>
        <Findings {...props} go={go} {...reports} teamOnly/>
      </>}
      {tab===11?<>{demo?<section><h2>示例不保存修改</h2><button onClick={()=>switchSpace("local")}>查看本机修改</button></section>:
        <Changes no={editNumber} choose={setEditNumber} assets={assets} initial={asset} inspect={inspect} edit={editPrompt}/>}
        {!!s.assets?.length&&<details><summary>以前保存的候选 · 未自动生效</summary>{s.assets.map(r=><p key={r.no}><button onClick={()=>r.id.startsWith("prompt/")?editPrompt(r.id):browseSkills(true)}>{r.id} · {r.reason}</button></p>)}</details>}
        {!!s.work?.length&&<details><summary>以前的处理记录 · {s.work.length}</summary>{s.work.map(r=><article key={r.id}><b>{r.title}</b><p>{r.fix}</p>{r.events.map((e,i)=><p key={i}>{e.note} {e.test}</p>)}{r.run&&<button onClick={()=>inspect(r.run,r.call)}>查看原请求</button>}</article>)}</details>}
      </>:tab===9?<LivePanel manage={(id,context,deviceId)=>{setDevice(deviceId);manage(id,context)}} key={space} initial={device} demo={demo} open={()=>switchSpace("local")} pair={id=>{setDevice(id);setRemote(true);go(3);history.replaceState(null,"","#devices")}}/>:tab===8?<Lens trace={phoneTrace} phone={demo?undefined:phone} phones={phones} work={{initial:source,manage}} key={space+phoneTrace+(source?.run??"")+"-"+source?.call} demo={demo} prompts={(call,method,point)=><RequestPrompts source={point} method={method} key={call.id} {...props} call={call}/>}/>:tab===10?<Assets initial={asset} key={space+asset} {...props} promptsOnly/>:tab===6?<Performance {...props} go={go} {...reports} key={space}/>:tab===7?<><Diagnostics {...props} go={go} evolve/><Findings {...props} go={go} {...reports} review/></>:tab===4&&skills?<Skills focus={focus} back={back} dirty={skillDirty} key={space+(focus?.id||"")} demo={demo} open={()=>switchSpace("local")} count={setUpdates} track={(id,run)=>{if(run)sessionStorage.setItem("lt."+id,run);setDevice(id);go(9)}} legacy={s.assets??[]}/>:tab===4&&phoneKnowledge?<KnowledgeView demo={demo} openCloud={openCloud} openLens={openLens}/>:tab===4?<Atlas inspect={(run,call)=>{locate({run,call});go(8)}} prompt={editPrompt} ids={assets.map(a=>a.id)} manage={manage} s={s} demo={demo} go={go}/>:tab===5?<Strategies {...props} target={target} go={go}/>:tab===0?<Queue {...props} target={target} go={go} key={space+target}/>:tab===1?<Versions {...props} target={target} go={go} key={space+target}/>:tab===3?remote?null:<details className="iq-more"><summary>按环节排查 · 技能、工具和规则</summary><Diagnostics {...props} go={go} manage={manage}/></details>:<Training {...props}/>}
      <footer><span>{demo?"示例数据 · 不会写入 LOOP":"本机调试 · 请求记录保存在本机"}</span>
        <span>{tab===10||tab===11?"随版配置 · shared/loop-prompts.json":"LOOP 调试台"}</span></footer>
      {modal&&<ImportBox {...props} close={()=>setModal(false)} done={()=>{setModal(false);go(0,-Date.now())}}/>}
    </main>}
  </>;
}
type Navigation={target:number;go:(tab:number,id?:number)=>void};
function Source({s,demo,save,available,open,problem}:Props&{available:boolean;open:()=>void;problem:string}){
  const [week,setWeek]=useState(false);
  if(demo)return <div className="source"><div><b>先试试下面的示例</b><p>想直接审核本机的新对话？连接一次，之后不用逐条录入。</p></div>
    <button className="primary" onClick={open}>连接本机 LOOP <Icon n="next"/></button></div>;
  if(s.feed?.enabled)return <div className="source"><div><b className="mint">自动收集中 · 已收到 {s.feed.seen} 条回答</b>
    <p className={problem?"red":""}>{problem||"每 12 秒检查一次。仅在本地审核，不用于模型训练。"}</p></div>
    <button onClick={()=>save({type:"feed",mode:"pause"},"已暂停，暂停期间的记录不会补收")}>暂停收集</button></div>;
  return <div className="source"><div><b>{available?"已找到本机 LOOP":"未找到本机 LOOP"}</b>
    <p>{available?"开启即确认有权审核本机新对话。仅保存处理过的问答文本，跳过附件，不上传、不用于训练。":"请先启动 LOOP，再刷新本页。"}</p>
    {!s.feed&&available&&<label className="checkbox"><input type="checkbox" checked={week} onChange={e=>setWeek(e.target.checked)}/>同时收集最近 7 天的对话</label>}</div>
    <button className="primary" disabled={!available} onClick={()=>save({type:"feed",mode:week&&!s.feed?"week":"start"},"自动收集已开启")}>{s.feed?"恢复收集":"开启自动收集"}</button></div>
}
function Queue({s,save,demo,target,go}:Props&Navigation){
  const [filter,setFilter]=useState(target>0?"all":"pending"),[search,setSearch]=useState(""),[selected,select]=useState(target);
  const view=assessments(s),guide=view.guide;
  const mismatch=(x:Sample)=>view.regression.includes(x)&&replay(x,guide).route!==x.expected;
  const filters=[["pending","待审核"],["wrong","已纠正"],["accepted","已审核"],["excluded","已跳过"],["all","全部"]];
  const matches=(x:Sample,k:string)=>k==="all"||x.status===k||(k==="wrong"&&x.status==="accepted"&&x.issue!=="判断正确");
  const all=s.samples.filter(x=>matches(x,filter)&&[x.question,x.source,x.issue,x.reason,number(x.id)].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const ranked=[...all].sort((a,b)=>Number(b.status==="pending")-Number(a.status==="pending")||priority(b,guide)-priority(a,guide)||b.count-a.count);
  const item=all.find(x=>x.id===selected)??ranked[0];
  useEffect(()=>{if(item&&selected!==item.id)select(item.id)},[item?.id]);
  const [limit,setLimit]=useState(80);
  const visible=ranked.slice(0,limit);
  if(item&&!visible.includes(item))visible.unshift(item);
  return <>
    <div className="filters">{filters.map(([k,t])=><button key={k} aria-pressed={k===filter} onClick={()=>{setFilter(k);select(0)}}>{t}<b>{s.samples.filter(x=>matches(x,k)).length}</b></button>)}
      <small>共收到 {s.samples.reduce((n,x)=>n+x.count,0)} 次提问</small></div>
    <div className="layout">
      <aside><div className="search"><Icon n="search"/><input aria-label="搜索问题" value={search} placeholder="搜索问题、来源或编号" onChange={e=>{setSearch(e.target.value);select(0)}}/></div>
        <div className="scroll">{visible.map(x=><button key={x.id} className="item" aria-pressed={x.id===item.id} onClick={()=>select(x.id)}>
          <div><code>{number(x.id)}</code><span>{x.source}</span>{x.count>1&&<strong>× {x.count}</strong>}<em className={mismatch(x)?"red":x.status}>{x.status==="pending"?signal(x,guide)||"待审核":mismatch(x)?"判断不符":x.status==="excluded"?"已跳过":x.issue==="判断正确"?"正确":"已纠正"}</em></div>
          <p>{x.question}</p>
        </button>)}
        {!visible.length&&<div className="empty">暂无符合条件的问题</div>}
        {ranked.length>limit&&<button className="more" onClick={()=>setLimit(limit+80)}>加载更多</button>}</div>
      </aside>
      {item?<Review key={item.id+"-"+item.revision} s={s} x={item} save={save} demo={demo} go={go}
        next={()=>select(ranked.find(x=>x.id!==item.id && x.status==="pending")?.id??item.id)}/>
        :<section className="empty">{search?"没有找到匹配的问题":filter!=="pending"?"这里还没有记录":s.feed?.enabled?"已全部看完，新回答会自动出现在这里。":demo?"示例已审完。连接本机 LOOP 后即可审核真实问答。":"开启自动收集后，LOOP 的新回答会出现在这里。"}</section>}
    </div></>;
}
function Review({x,s,save,demo,go,next}:{x:Sample;s:Store;save:Save;demo:boolean;go:Navigation["go"];next:()=>void}){
  const {route,hint}=replay(x,current(s));
  const [fixing,setFixing]=useState(false);
  const [chosen,setChosen]=useState<Route>("manual");
  const why=signal(x,current(s));
  const [draft,setDraft]=useState<Label>({status:x.status,expected:x.status==="pending"?(route==="skip"?"manual":route):x.expected,
    issue:x.issue,reason:x.reason,answer:x.answer,reviewer:x.reviewer||localStorage.getItem("reviewer")||(demo?"示例审核员":""),train:x.train});
  function edit(p:Partial<Label>){setDraft({...draft,...p})}
  async function quick(kind:"correct"|"fix"|"skip"){
    const fixed=kind==="fix",skip=kind==="skip";
    const source=recorded(x);
    const mismatch=chosen!=="manual"&&source!==undefined&&source!==chosen;
    const label:Label={
      status:skip?"excluded":"accepted",expected:fixed?chosen:"manual",
      reviewer:draft.reviewer||"本机审核员",train:false,
      issue:fixed?(mismatch&&draft.issue!=="执行失败"?"入口选错":draft.issue):"判断正确",answer:fixed?draft.answer:"",
      reason:fixed?draft.reason||(chosen==="manual"?"参考人工纠正的回答":"人工指定应选择"+titles[chosen]):skip?"本轮跳过":"人工确认原回答正确",
    };
    if(await save({type:"label",id:x.id,revision:x.revision,label},skip?"已跳过，可在已跳过中找回":fixed?"纠正已保存，可在已纠正中查看":"已标为正确")){
      next();
    }
  }
  async function submit(status:Label["status"]){
    if(await save({type:"label",id:x.id,revision:x.revision,label:{...draft,status,train:status==="accepted"&&draft.train}},"审核已保存")){
      if(!demo)localStorage.setItem("reviewer",draft.reviewer);next();
    }
  }
  return <section className="review">
    <div className="row"><code>{number(x.id)}</code><Badge tone={x.status}>{statusNames[x.status]}</Badge><small>{x.source}　·　{platformName(x.platform)}　·　{date(x.created)}</small>
    <button className="link danger" onClick={()=>{if(confirm("永久移除此条本地样本及标注？历史轮次仅保留编号和判断结果。"))save({type:"remove",id:x.id,revision:x.revision},"已移除本地样本")}}>移除</button></div>
    {x.previous&&<div className="subtle">上一问　{x.previous}</div>}
    <div className="exchange"><small>用户问</small><h2>{x.question}</h2>
    <small>LOOP 当时的回答　{x.version}</small><p>{x.observed||"没有记录原回答，无法直接判断对错。"}</p>
    {x.correction&&<><small>用户后来补充</small><p>{x.correction}</p></>}
    {why&&x.observed&&<div className="why">{why==="用户纠正"?"用户随后纠正了 LOOP，请核对上面的回答。":why==="疑似失败"?"回答提到了失败或限制，请核对是否处理得当。":"用户问的是一段时间的变化，回答可能只给了当前总数。"}</div>}</div>
    <Path x={x}/>
    {x.status==="pending"&&!fixing&&<div className="quick">
      <b>{x.observed?"这次答对了吗？":"能给出合适的回答吗？"}</b>
      <div className="actions">
      <button className="link" onClick={()=>quick("skip")}>跳过</button>
      <button onClick={()=>{setFixing(true);edit({issue:why==="疑似失败"?"执行失败":why==="可能答偏"?"入口选错":"回答质量"})}}>{x.observed?"不对，纠正一下":"补充回答"}</button>
      {x.observed&&<button className="primary" onClick={()=>quick("correct")}><Icon n="check"/>答对了</button>}</div></div>}
    {fixing&&<div className="fix">
      {(route!=="skip"||x.platform==="xhs"||x.question.includes("小红书"))&&<div className="pick"><small>应该看哪里？选一个就能保存，无需重写回答。</small>
        <div>{keys.map(k=><button key={k} aria-pressed={chosen===k} onClick={()=>setChosen(chosen===k?"manual":k)}>{k==="trend"?"历史 / 创作者中心":titles[k]}</button>)}</div></div>}
      <label>你会怎么回答？{chosen!=="manual"&&"（选填）"}<textarea rows={2} placeholder="写一句正确的回答，或者告诉 LOOP 这次应该怎么做。" value={draft.answer} onChange={e=>edit({answer:e.target.value})}/></label>
      <div className="row bottom"><small>保存后自动查看下一条</small><button onClick={()=>setFixing(false)}>返回</button>
      <button className="primary" disabled={chosen==="manual"&&!draft.answer.trim()} onClick={()=>quick("fix")}>保存纠正 <Icon n="next"/></button></div>
    </div>}
    {x.status==="accepted"&&<div className="feedback"><b>{x.issue==="判断正确"?"已确认回答正确":"已纠正"}</b>
      <p>{x.answer||x.reason}</p>
      <button className="link" onClick={()=>go(5,x.id)}>策略管理 · {states[assessments(s).state(x)]} →</button>
      {assessments(s).regression.includes(x)&&<button className="link" onClick={()=>go(1,x.id)}>用这条反馈改进经验 <Icon n="next"/></button>}</div>}
    <details className="advanced"><summary>更多选项 · 查看判断依据、修改分类或标注训练答案</summary>
    <div className="compare"><div><small>当前规则回放　R{s.rounds.length}</small><p className="mint">{titles[route]}</p></div><div>{hint||"本轮没有追加小红书经验"}</div></div>
    <div className="row"><h3>人工标注</h3>{assessments(s).regression.includes(x)&&<button className="link" onClick={()=>go(1,x.id)}>用已保存标注校准 Skill <Icon n="next"/></button>}</div>
    <div className="fields">
      <label>期望判断<select value={draft.expected} onChange={e=>edit({expected:e.target.value as Route})}>
        {Object.entries(titles).map(([k,t])=><option key={k} value={k}>{t}</option>)}</select></label>
      <label>原结果评价<select value={draft.issue} onChange={e=>edit({issue:e.target.value as Label["issue"]})}>
        {issues.map(t=><option key={t}>{t}</option>)}</select></label>
    </div>
    <label>判断依据<textarea rows={2} value={draft.reason} placeholder="用户想解决什么问题？什么情况下可以停止？" onChange={e=>edit({reason:e.target.value})}/></label>
    <label>理想回答 <small>用于训练时必填</small><textarea rows={3} placeholder="直接写给用户的回答，不填内部流程或推理过程" value={draft.answer} onChange={e=>edit({answer:e.target.value})}/></label>
    <div className="row end"><label>审核人<input value={draft.reviewer} placeholder="内部代号" onChange={e=>edit({reviewer:e.target.value})}/></label>
      <label className="checkbox"><input type="checkbox" checked={draft.train} disabled={demo||!x.consent||!allowsTraining(x)} onChange={e=>edit({train:e.target.checked})}/>
        {demo?"示例不进入训练集":!allowsTraining(x)?"当前策略不允许训练":x.consent?"确认已脱敏，允许训练 · "+x.consent:"无训练授权，仅内部审核"}</label></div>
    <div className="row bottom"><small>{x.reviewed?x.reviewer+" · "+date(x.reviewed):"尚未审核"}</small>
      <button onClick={()=>submit("excluded")}>排除样本</button><button className="primary" onClick={()=>submit("accepted")}><Icon n="check"/>通过并继续</button></div>
    </details>
  </section>
}
function Versions({s,save,demo,target,go}:Props&Navigation){
  const [idx,setIdx]=useState(target>0||!s.rounds.length?-1:s.rounds.length-1);
  const round=s.rounds[idx];
  const view=assessments(s),eligible=view.regression;
  const [ids,setIds]=useState<number[]>(target>0?[target]:[]);
  const initial=eligible.find(x=>x.id===target)?.expected;
  const [key,setKey]=useState<XhsRoute>(initial&&initial!=="manual"&&initial!=="skip"?initial:"trend");
  const [entry,setEntry]=useState(current(s)[key]),[reason,setReason]=useState("");
  const [author,setAuthor]=useState(localStorage.getItem("reviewer")||(demo?"示例审核员":""));
  const guide={...current(s),[key]:entry};
  const results=round?.results??score(s,guide);
  const metrics=stats(results);
  const old=round ? round.before??(s.rounds[idx-1]?.guide??s.base)[round.key] : current(s)[key];
  const updated=round?.guide[round.key]??entry;
  const setSkill=(k:XhsRoute)=>{setKey(k);setEntry(current(s)[k])};
  const refs=round?.references??ids;
  const saveRound=async()=>{
    if(await save({type:"round",parent:s.rounds.length,key,author,reason,hint:entry.hint,
      phrases:entry.phrases.map(x=>x.trim()).filter(Boolean),references:ids},"已创建本地版本，未发布到客户端")){
      setIdx(s.rounds.length);setReason("");setIds([]);
    }
  };
  return <div className="layout versions"><aside>
    <div className="sidehead"><b>小红书 · 数据判断</b><button className="primary" onClick={()=>{setSkill(key);setIdx(-1)}}><Icon n="add"/>新一轮</button></div>
    {idx<0&&<div className="draft">正在编辑　R{s.rounds.length+1}</div>}
    {[...s.rounds].reverse().map(r=><button className="item" key={r.no} aria-pressed={idx===r.no-1} onClick={()=>setIdx(r.no-1)}>
      <div><code>R{r.no}</code><span>{titles[r.key]} {view.skipped.includes(r.no)?"· 已停用":""}</span><em>{r.references.length} 条依据</em></div>
      <p>{r.reason}</p><small>{r.author}　·　{date(r.time)}</small></button>)}
    <details className="baseline"><summary>R0　初始经验</summary>{keys.map(k=><p key={k}><b>{titles[k]}</b>　{s.base[k].hint}</p>)}</details>
  </aside>
  <section>
    <div className="row"><Badge tone="mint">{round?(view.skipped.includes(round.no)?"历史快照 · 已停用":"已保存"):"草稿"}</Badge><code>R{round?round.no-1:s.rounds.length} → R{round?.no??s.rounds.length+1}</code><small>仅本地 · 未发布</small></div>
    {round&&<div className="row actions">
      {(view.paused.has(round.no)||view.effective.includes(round.no))&&<button onClick={async()=>{
        const resume=view.paused.has(round.no);
        if(!confirm(resume?"恢复并重新检查这轮和依赖它的本地改动？":"回滚这轮本地改动？依赖它的后续版本会暂停。不会改变已发布的客户端。"))return;
        await save({type:"version",no:round.no,decision:resume?"resume":"pause",author:author||"本机审核员"},resume?"已恢复本地版本":"已回滚本地版本");
      }}>{view.paused.has(round.no)?"恢复并验证":"回滚本轮"}</button>}
      <small>{s.versionLog?.filter(e=>e.no===round.no).map(e=>(e.action==="pause"?"回滚":"恢复")+" · "+e.by+" · "+date(e.at)).join(" / ")}</small></div>}
    {round?<><h2>{titles[round.key]} <small>　{round.author}　·　{date(round.time)}</small></h2><p>{round.reason}</p></>:<>
      <h2>校准小红书经验</h2>
      <div className="fields"><label>修改场景<select value={key} onChange={e=>setSkill(e.target.value as XhsRoute)}>{keys.map(k=><option key={k} value={k}>{titles[k]}</option>)}</select></label>
        <label>修改人<input value={author} placeholder="内部代号" onChange={e=>setAuthor(e.target.value)}/></label></div>
      <label>变更原因<input value={reason} placeholder="概括标注揭示的问题，不要复制用户隐私" onChange={e=>setReason(e.target.value)}/></label>
      <label>经验提示<textarea rows={4} value={entry.hint} onChange={e=>setEntry({...entry,hint:e.target.value})}/></label>
      {key!=="refresh"&&key!=="public"&&<label>补充匹配短语 <small>每行一条，只在已识别的数据问题中生效</small><textarea rows={2} value={entry.phrases.join("\n")} onChange={e=>setEntry({...entry,phrases:e.target.value.split("\n")})}/></label>}
    </>}
    <h3>关联标注　<small>{refs.length} 条</small></h3>
    {round?refs.map(id=>{
      const x=s.samples.find(a=>a.id===id);
      const evidence=round.evidence?.find(v=>v.id===id);
      const snapshot=round.results.find(v=>v.id===id);
      return <div key={id}><button className="ref" disabled={!x} onClick={()=>go(0,id)}>{number(id)}　{x?.question||"已移除"}<Icon n="next"/></button>
        {x&&snapshot&&<small>当时标注 · {titles[snapshot.expected]}　{evidence?.reason??(snapshot.revision===x.revision?x.reason:"已重新标注")}</small>}</div>;
    }):<div className="refs">{eligible.map(x=><label className="checkbox" key={x.id}><input type="checkbox" checked={ids.includes(x.id)} onChange={e=>setIds(e.target.checked?[...ids,x.id]:ids.filter(i=>i!==x.id))}/>{number(x.id)}　{x.question} <small>· {titles[x.expected]}</small></label>)}
    {!eligible.length&&<button className="link" onClick={()=>go(0)}>先审核一条小红书样本 <Icon n="next"/></button>}</div>}
    <h3>Skill 改动</h3>
    {updated.hint!==old.hint&&<><small>经验提示</small><Diff from={old.hint} to={updated.hint}/></>}
    {updated.phrases.join("\n")!==old.phrases.join("\n")&&<><small>匹配短语</small><Diff from={old.phrases.join("、")} to={updated.phrases.join("、")}/></>}
    {JSON.stringify(updated)===JSON.stringify(old)&&<small>修改经验提示或匹配短语后，这里会显示差异。</small>}
    <h3>判断回归　<small>{round?"保存时的结果 · "+round.engine:"当前草稿实时对比"}</small></h3>
    <div className="stats"><div>改前符合<b>{metrics.prior} / {metrics.total}</b></div><div>改后符合<b>{metrics.passed} / {metrics.total}</b></div><div>修正<b className="mint">{metrics.fixed}</b></div><div>退步<b className={metrics.broken?"red":""}>{metrics.broken}</b></div></div>
    <small>只比较期望判断与实际匹配。提示词对最终回答的影响需人工复核。</small>
    <div className="table"><table><thead><tr><th>样本</th><th>改前</th><th>改后</th><th>期望</th></tr></thead><tbody>
      {[...results].sort((a,b)=>Number(b.before!==b.after)-Number(a.before!==a.after)).map(r=>{
        const x=s.samples.find(x=>x.id===r.id);
        return <tr key={r.id}><td><button className="link" disabled={!x} onClick={()=>go(0,r.id)}>{number(r.id)}{!x?" 已移除":x.revision!==r.revision?" 已重标":""}</button></td>
        <td>{titles[r.before]}</td><td className={r.after!==r.expected?"red":"mint"}>{titles[r.after]}</td><td>{titles[r.expected]}</td></tr>})}</tbody></table></div>
    {!round&&<div className="row bottom"><small>{metrics.broken?"请先处理退步样本":"保存后作为下一轮的比较基线"}</small>
      <button className="primary" disabled={!!metrics.broken||!ids.length||!reason.trim()||!author.trim()||!entry.hint.trim()||JSON.stringify(updated)===JSON.stringify(old)} onClick={saveRound}>保存本轮</button></div>}
  </section></div>
}
function Training({s,download,demo,save}:Props){
  const view=assessments(s),gold=view.usable.filter(x=>!demo&&trainable(x));
  const invalid=(e:NonNullable<Store["exports"]>[number])=>[...new Set([...e.withdrawn,...e.ids.filter(id=>!gold.some(x=>x.id===id))])];
  const [ref,setRef]=useState("");
  const n=s.samples.filter(x=>x.consent===ref&&ref).length;
  return <>
    <div className="stats wide">{[["所有问题",s.samples.length],["审核通过",s.samples.filter(x=>x.status==="accepted").length],["已确认可训练",gold.length],["未进入训练集",s.samples.length-gold.length]].map(([k,v])=><div key={k}>{k}<b>{v}</b></div>)}</div>
    <div className="layout data">
      <section><h2>导出数据集</h2><small>相同问题固定分组，按约 9∶1 划分训练和验证。导出时去重，冲突标注会拦截导出。</small>
      {(["train","validation","regression"] as const).map((name,i)=>{
        const count=i===2?view.regression.length:gold.filter(x=>split(x)===name).length;
        return <div key={name} className="export"><div><b>{["训练集","验证集","内部回归集"][i]}　<code>{count} 条候选</code></b>
          <p>{i===2?"用于测试 Skill，只含问题、上下文和期望判断。不可用于训练。":"仅含已确认训练授权的脱敏问题和人工理想回答，附样本编号与标签。"}</p></div>
          <button disabled={!count||(name==="regression"?!!view.blocked.length:view.blockedTraining.some(x=>split(x)===name))} onClick={()=>download(name)}><Icon n="down"/>JSONL</button></div>})}
      </section>
      <section><h2>训练授权</h2><p>先由人工核验授权凭据，再逐条审核问题和理想回答。凭据编号只留在本机，不写入训练文件。</p>
        <label>按凭据编号撤回<input placeholder="输入完整授权编号" value={ref} onChange={e=>setRef(e.target.value.trim())}/></label>
        <p><small>撤回会禁止后续导出，已经导出的副本需另行清退。</small></p>
        <button disabled={!n} onClick={async()=>{if(confirm("确认撤回这 "+n+" 条样本的训练许可？")&&await save({type:"revoke",consent:ref},"已撤回训练许可"))setRef("")}}>撤回授权 · {n} 条</button>
      </section>
    </div>
    <section className="inventory"><h3>可训练样本</h3>
    {gold.map(x=><div className="ref" key={x.id}><code>{number(x.id)}</code>{x.question}<Badge>{split(x)==="train"?"训练":"验证"}</Badge><small>{x.reviewer}</small></div>)}
    {!gold.length&&<div className="empty">{demo?"示例工作区不产生训练数据。":"暂无审核通过且具备训练授权的样本。"}</div>}</section>
    {!!s.exports?.length&&<section className="inventory"><h3>导出记录</h3><small>记录本机生成的文件。撤回授权、移除样本或修改训练答案后，需清退标记的旧副本。</small>
      {s.exports.map(e=><div className="export" key={e.revision}><div><code>loop-{e.name}-r{e.revision}.jsonl</code>
        <p>{date(e.time)} · {e.ids.length} 条</p>
        {invalid(e).length>0&&<p className="red">需清退　{invalid(e).map(number).join("、")}</p>}</div></div>)}</section>}
  </>
}
function ImportBox({save,demo,close,done}:Props&{close:()=>void;done:()=>void}){
  const [text,setText]=useState(""),[fields,setFields]=useState({platform:"",version:"",source:demo?"合成样本":"",observed:"",previous:"",consent:""});
  const [authorized,authorize]=useState(false),[error,setError]=useState("");
  let rows:Input[]=[],warning="";
  if(text.trim())try{rows=parseInput(text,fields)}catch(e){warning=(e as Error).message}
  const input=(k:keyof typeof fields,t:string,placeholder="")=><label>{t}<input placeholder={placeholder} value={fields[k]} onChange={e=>setFields({...fields,[k]:e.target.value})}/></label>;
  return <div className="shade"><section role="dialog" aria-modal="true" aria-label="录入问题">
    <div className="row"><h2>录入问题</h2><button aria-label="关闭" onClick={close}><Icon n="close"/></button></div>
    <small>{demo?"当前为示例工作区，请仅使用合成内容。":"每行一个问题，或粘贴 JSONL。录入前请人工检查敏感信息。"}</small>
    <label>问题原文<textarea autoFocus rows={4} placeholder="看看小红书今天涨了多少粉？" value={text} onChange={e=>setText(e.target.value)}/></label>
    <div className="row"><label className="file">选择 TXT 或 JSONL<input type="file" accept=".txt,.jsonl" onChange={async e=>{
      const file=e.target.files?.[0];if(!file)return;if(file.size>3000000){setError("请拆分为 3 MB 以内的文件");return}
      setText(await file.text());setError("");
    }}/></label><small>{rows.length} 条 · 每批最多 500 条</small></div>
    <details><summary>查看批量格式</summary><code>{JSON.stringify({question:"看看粉丝数",platform:"xhs",previous:"",observed:"只给了昨天的数字",version:"0.2",source:"反馈批次A",consent:""})}</code></details>
    <div className="fields">{input("source","来源批次","匿名来源编号")}
      <label>指定账号平台<select value={fields.platform} onChange={e=>setFields({...fields,platform:e.target.value})}><option value="">未指定</option>{platforms.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      {input("version","当时的版本")}{!demo&&input("consent","训练授权凭据编号","如 team-A01，无授权请留空")}
    </div>
    {input("previous","上一问（可选）")}{input("observed","当时的实际结果（可选）")}
    {rows.length>0&&<details open><summary>脱敏预览 · {rows.length} 条</summary><div className="refs">{rows.map((x,i)=><p key={i}>{[x.question,x.previous,x.observed,x.source,x.consent].filter(Boolean).join(" · ")}</p>)}</div></details>}
    <label className="checkbox"><input type="checkbox" checked={authorized} onChange={e=>authorize(e.target.checked)}/>{demo?"确认仅包含合成样本":"确认有权用于内部排查，已复核脱敏内容与授权范围"}</label>
    <div className="row bottom"><small className="red">{warning||error}</small><button onClick={close}>取消</button><button className="primary" disabled={!authorized||!rows.length||rows.some(x=>!x.source)}
      onClick={async()=>{if(await save({type:"import",authorized,rows},"已汇总 "+rows.length+" 条提问"))done()}}>导入并合并重复项</button></div>
  </section></div>
}
createRoot(document.getElementById("app")!).render(<App/>);
