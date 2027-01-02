import {useEffect,useState} from "react";
import {loop,type AppInfo,type PhoneView,type RunView,type SkillCard} from "../api";
import {latestCheck,separate} from "../compatibility";
import {packageOf} from "../operations";
import type {Ctx} from "../LoopApp";
import { UserError } from "./developerMode";

type Props={ctx:Ctx;primary:PhoneView;app:AppInfo};
type Check={since:number;reviewed:Record<string,boolean>};
type Snapshot={candidate:AppInfo;skills:SkillCard[];runs:RunView[];check?:Check;key:string};
export function Compatibility({ctx,primary,app}:Props){
  const [open,toggle]=useState(false);
  const [id,select]=useState("");
  const choices=ctx.phones.filter(p=>separate(primary,p));
  const phone=choices.find(p=>p.id===id);
  return <details className="pnl op-block" style={{padding:"12px 16px"}} onToggle={e=>toggle(e.currentTarget.open)}>
    <summary style={{cursor:"pointer"}}>{app.name} · 更新前用另一部手机验证</summary>
    {open && <>
      <p className="dim">请先在独立测试机安装目标版本，登录专用测试账号。这里不会更新「{primary.name}」上的 App。</p>
      {choices.length?<select aria-label="独立测试机" value={phone?.id??""} onChange={e=>select(e.target.value)}>
        <option value="">选择测试机</option>{choices.map(p=><option key={p.id} value={p.id}>{p.name} · {p.model||p.id}</option>)}
      </select>:<p>先接入另一部测试手机。</p>}
      {phone && <Candidate key={phone.id} {...{ctx,primary,app,phone}}/>}
    </>}
  </details>
}
function Candidate({ctx,primary,app,phone}:Props & {phone:PhoneView}){
  const accounts=ctx.today?.accounts.filter(a=>a.phoneId===phone.id && packageOf(a.platform)===app.package)??[];
  const [selected,choose]=useState("");
  const account=accounts.find(a=>a.id===selected);
  const [info,update]=useState<Snapshot>();
  const [error,fail]=useState("");
  const [busy,lock]=useState(false);
  const [reload,refresh]=useState(0);
  const [pending,queue]=useState<Record<string,string>>({});
  useEffect(()=>{
    let stale=false;
    update(undefined); fail("");
    (async()=>{
      const [test,catalog]=await Promise.all([loop.phoneInfo(phone.id),loop.skills("")]);
      const candidate=test.apps.find(a=>a.package===app.package);
      if(!candidate?.version)throw Error("请先在测试机安装目标版本并确认设备在线");
      const skills=catalog.filter(s=>s.app===app.package);
      const key="loop.preflight."+JSON.stringify([primary.id,primary.serial,app.package,app.version,phone.id,phone.serial,account?.id,candidate.version,skills.map(s=>[s.id,s.version]).sort()]);
      const check:Check|undefined=account?JSON.parse(localStorage.getItem(key)??"null"):undefined;
      const runs=check?await loop.phoneRuns(phone.id,check.since):[];
      if(!stale)update({candidate,skills,key,runs,check});
    })().catch(e=>{if(!stale)fail(String(e))});
    return ()=>{stale=true};
  },[primary.id,primary.serial,phone.id,phone.serial,app.package,app.version,account?.id,reload]);
  const save=(check:Check)=>{
    if(!info)return;
    try{localStorage.setItem(info.key,JSON.stringify(check));update({...info,check});fail("")}
    catch{fail("无法保存到本机，请检查可用空间")}
  };
  const launch=async (skill:SkillCard)=>{
    if(!account||!info?.check||busy)return;
    if(!confirm("在「"+phone.name+"」使用 "+account.handle+" 执行一次"+skill.title+"？会打开 App 并读取数据，请确认这是专用测试账号。"))return;
    lock(true);fail("");
    try{
      const live=await loop.phoneInfo(phone.id);
      if(live.apps.find(a=>a.package===app.package)?.version!==info.candidate.version) {
        refresh(n=>n+1);throw Error("版本已变更，请重新检查");
      }
      const id=await loop.runSkillNow(skill.id,phone.id,account.id,{});
      queue(prev=>({...prev,[skill.id]:id}));
      ctx.toast("已提交到测试机，完成后刷新结果");
    }catch(e){fail(String(e))}finally{lock(false)}
  };
  const check=info?.check;
  const same=app.version===info?.candidate.version;
  const rows=info?.skills.map(skill=>{
    const run=check && account?latestCheck(info.runs,phone.id,account.id,skill.id,check.since):undefined;
    const waiting=pending[skill.id] && !info.runs.some(r=>r.id===pending[skill.id] && r.endedAt!=null);
    const reviewed=run && !waiting?check?.reviewed[run.id]:undefined;
    return {skill,run,waiting,reviewed};
  })??[];
  const complete=rows.length===app.skills.length && rows.length>0 && rows.every(r=>r.reviewed && r.run?.status==="done");
  return <>
    <button className="btn sm" disabled={busy} onClick={()=>refresh(n=>n+1)}>刷新版本与结果</button>
    {error && <p role="alert"><UserError error={error} /></p>}
    {!info && !error && <p>读取测试机…</p>}
    {info && <>
      <p>当前 {app.version} → 测试机 {info.candidate.version} · {same?"版本相同，请先在测试机更新":info.candidate.verified===true?"符合流程声明的版本范围":"版本范围未覆盖，暂缓更新"}</p>
      {!same && (accounts.length?<select aria-label="测试账号" disabled={busy} value={account?.id??""} onChange={e=>{choose(e.target.value);queue({})}}>
        <option value="">确认专用测试账号</option>{accounts.map(a=><option key={a.id} value={a.id}>{a.handle}</option>)}
      </select>:<p>请先在测试机绑定对应平台的测试账号。</p>)}
      {!same && account && (!check?<button className="btn sm pri" onClick={()=>save({since:Date.now(),reviewed:{}})}>开始记录验证</button>:<>
        <p className="dim">从 {new Date(check.since).toLocaleString()} 起，核对这部手机及账号的执行记录。测试期间请勿切换版本。涉及互动或发布的流程请在测试账号单独安排，仍按原授权审批。结果仅存本机。</p>
        {rows.map(({skill,run,waiting,reviewed})=><div key={skill.id} className="op-line">
          <b>{skill.title}</b><span className="sp"/>
          <span>{waiting?"已提交，完成后刷新":!run?"待验证":run.status==="failed"?"执行失败":reviewed===true?"核对通过":reviewed===false?"未通过":"请核对实际结果"}</span>
          {run && <button className="btn sm" onClick={()=>ctx.trace(run.id)}>回放</button>}
          {run?.status==="done" && !waiting && [true,false].map(ok=><button className="btn sm" key={String(ok)} disabled={reviewed===ok} onClick={()=>save({...check,reviewed:{...check.reviewed,[run.id]:ok}})}>{ok?"通过":"有问题"}</button>)}
          {["xhs.read_stats","xhs.morning_check"].includes(skill.id) && !skill.commits.length && <button className="btn sm" disabled={busy||!!waiting} onClick={()=>launch(skill)}>测试一次</button>}
        </div>)}
        <p>{complete && info.candidate.verified===true?"全部流程已核对，可考虑更新。":"暂缓更新，先核对全部流程与版本范围。"}</p>
      </>)}
    </>}
  </>
}
