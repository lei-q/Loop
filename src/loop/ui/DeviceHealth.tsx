import { useEffect, useRef, useState } from "react";
import type { Ctx } from "../LoopApp";
import { loop, skillTitle, type DeviceHealth, type DeviceEvent, type PhoneView } from "../api";
import { Diagnose } from "./Diagnose";
import "./deviceHealth.css";
import { UserError } from "./developerMode";

const apps:Record<string,string>={"com.tencent.mm":"微信","com.tencent.mobileqq":"QQ","com.tencent.wework":"企业微信","com.xingin.xhs":"小红书","com.ss.android.ugc.aweme":"抖音"};
const labels:Record<string,string>={"device.connected":"连接已恢复","device.disconnected":"连接中断","device.mismatch":"设备身份需核对","device.moved":"已切换连接",
  "task.done":"任务完成","task.failed":"任务失败","task.reviewed":"已核实提交","human.login":"请登录","human.verify":"等待验证","human.face":"等待本人验证","human.pay":"等待本人处理",
  "comment.new":"新评论线索","business.lead":"可能有商务咨询","material.received":"收到新素材","transfer.sent":"文件已发出"};
const stamp=(at?:number)=>at?new Date(at).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"}):"暂无记录";
const size=(bytes?:number)=>bytes==null?"未读取":(bytes/1073741824).toFixed(1)+" GB";
export function blocked(p:PhoneView) { return !p.cloud && !!p.linkState && p.linkState!=="online"; }
export function linkLabel(s?:string|null) {
  return ({online:"已连接",paused:"已暂停连接",checking:"正在核对设备",mismatch:"设备身份不符",offline:"离线"} as Record<string,string>)[s??""]??"连接待核实";
}

export function DeviceSignals({ctx,phoneId,tick,compact=false}:{ctx:Ctx;phoneId?:string;tick:number;compact?:boolean}){
  const [items,setItems]=useState<DeviceEvent[]>([]);
  const [phone,choose]=useState(phoneId??"");
  const [app,pick]=useState("");
  const [account,setAccount]=useState("");
  const [err,error]=useState("");
  const [missed,gap]=useState(false);
  const [loaded,ready]=useState(false);
  const cursor=useRef<number|undefined>(undefined);
  useEffect(()=>{cursor.current=undefined;setItems([]);ready(false);gap(false)},[phone,app,account]);
  useEffect(()=>{
    let active=true, timer:number;
    async function load(){
      try {
        const args={kind:compact?"business.lead":undefined,phoneId:phone||undefined,accountId:account||undefined,app:app||undefined};
        let p=await loop.deviceEvents({...args,since:compact?undefined:cursor.current});
        if(!active)return;
        if(p.missed){gap(true);p=await loop.deviceEvents(args);if(!active)return;}
        const fresh=compact||cursor.current===undefined||p.missed;
        cursor.current=p.next;
        setItems(old=>[...new Map([...p.items,...(fresh?[]:old)].map(e=>[e.seq,e])).values()].sort((a,b)=>b.seq-a.seq).slice(0,50));
        error("");ready(true);
        timer=window.setTimeout(load,p.more&&!fresh?200:15000);
      }catch(e){if(active){error(String(e));timer=window.setTimeout(load,30000)}}
    }
    void load();return()=>{active=false;clearTimeout(timer)};
  },[phone,account,app,tick,compact]);
  const display=compact?items.filter(e=>e.kind==="business.lead"&&Date.now()-e.at<86400000).slice(0,3):items;
  if(compact&&!display.length)return null;
  return <section className="device-signals">
    {!compact&&<><div className="dh-line"><b>最近动态</b>
      {!phoneId&&<select aria-label="筛选设备" value={phone} onChange={e=>{choose(e.target.value);setAccount("")}}><option value="">所有设备</option>{ctx.phones.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select>}
      <select aria-label="筛选账号" value={account} onChange={e=>setAccount(e.target.value)}><option value="">全部账号</option>{ctx.today?.accounts.filter(a=>!phone||a.phoneId===phone).map(a=><option key={a.id} value={a.id}>{a.handle}</option>)}</select>
      <select aria-label="筛选应用" value={app} onChange={e=>pick(e.target.value)}><option value="">全部应用</option>{Object.entries(apps).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></div>
      {missed&&<small>部分记录已过期，已重新加载最近动态</small>}
      {err?<span role="alert">{err}</span>:!display.length&&<span className="dim">{loaded?"没有匹配的动态":"正在读取动态…"}</span>}</>}
    {display.map(e=>{
      const p=ctx.phones.find(p=>p.id===e.phoneId), a=ctx.today?.accounts.find(a=>a.id===e.accountId);
      return <div className="dh-line" key={e.seq}>
        <span>{labels[e.kind]??"设备变化"}<small>{[a?.handle,p?.name,e.app&&apps[e.app],stamp(e.at)].filter(Boolean).join(" · ")}</small></span>
        {e.kind.startsWith("task.")?<button className="plain" onClick={()=>ctx.trace(e.objectId)}>执行轨迹</button>:
          e.kind.startsWith("material.")||e.kind.startsWith("transfer.")?<button className="plain" onClick={()=>ctx.files("",{mode:e.kind.startsWith("material.")?"inbox":"history"})}>查看文件</button>:
          p?<button className="plain" onClick={()=>ctx.pip(p.id)}>查看手机</button>:<small>原设备不可用</small>}
      </div>
    })}
  </section>;
}

export function HealthPanel({ctx,p,tick=0,onMirror}:{ctx:Ctx;p:PhoneView;tick?:number;onMirror?:()=>void}){
  const [health,set]=useState<DeviceHealth>();
  const [error,fail]=useState("");
  const [busy,wait]=useState(false);
  const [confirm,ask]=useState("");
  const [review,check]=useState("");
  const [revision,update]=useState(0);
  const serial=useRef(0);
  async function load(action="status",subject?:string){
    const current=++serial.current;
    wait(true);fail("");
    try{
      const h=await loop.deviceHealth(p.id,action,subject);
      if(current!==serial.current)return;
      set(h);ask("");
      if(action!=="status"){
        ctx.refresh();update(n=>n+1);
        if(action==="restart_mirror")onMirror?.();
      }
    }catch(e){if(current===serial.current)fail(String(e))}
    finally{if(current===serial.current)wait(false)}
  }
  useEffect(()=>{void load();return()=>{serial.current++}},[p.id,p.serial]);
  async function reviewed(done:boolean){
    wait(true);
    try{await loop.resolveSubmit(p.id,review,done);check("");ctx.refresh();await load()}
    catch(e){fail(String(e));wait(false)}
  }
  const c=health?.connection;
  return <div className="dh-panel">
    <div className="dh-line"><b>{p.cloud?"云机自动化连接":p.serial.includes(":")?"网络连接":"设备连接"} · {linkLabel(c?.state??p.linkState)}</b>
      <button className="btn sm" disabled={busy} onClick={()=>void load(c?.paused?"status":"retry")}>{busy?"检查中…":"重新检测"}</button>
      {c?.paused&&<button className="btn sm pri" disabled={busy} onClick={()=>void load("retry")}>恢复连接</button>}
    </div>
    {error&&<span role="alert"><UserError error={error} /></span>}
    {health&&c&&<>
      <div className="dh-stats">
        <div>最近在线<b>{stamp(c.lastSeen)}</b>{c.failures>0&&<small>连续 {c.failures} 次未连接</small>}</div>
        <div>可用存储<b>{size(health.storageFree)}</b>{health.storageTotal!=null&&<small>共 {size(health.storageTotal)} · {stamp(health.measured)}</small>}</div>
        <div>{c.state==="online"?"进行中及待处理":"可能受影响"}<b>{health.jobs.length} 项任务</b></div>
      </div>
      {c.reason&&<div role="status">{c.reason}</div>}
      {p.cloud&&<span className="dim">云机画面和自动化通道分别连接，画面状态请以实际投屏为准。</span>}
      <div className="dh-line"><span>通知读取<small>{health.sources.some(s=>s.available===false)?"部分应用读取失败，请检查通知权限":health.sources.some(s=>s.available)?"最近一次读取正常":"尚未检测，开启提醒或评论任务后检查"}</small></span>
        <span>账号登录<small>{health.login.length?"有待处理的登录请求":"暂无登录请求，实际状态以应用为准"}</small></span>
      </div>
      {health.login.length>0&&<div className="dh-line"><span>需要登录 · {health.login.join("、")}</span><button className="plain" onClick={()=>ctx.pip(p.id)}>查看手机</button></div>}
      <div className="dh-line">
        {!p.cloud&&!c.paused&&<>
          <button className="btn sm" disabled={busy||c.state!=="online"} onClick={()=>void load("restart_mirror")}>恢复投屏</button>
          {confirm==="pause"?<><span>暂停自动连接和队列，保留设备及账号</span><button className="btn sm" disabled={busy} onClick={()=>void load("pause")}>确认暂停</button><button className="plain" onClick={()=>ask("")}>取消</button></>:
          <button className="plain" disabled={busy} onClick={()=>ask("pause")}>暂停连接</button>}</>}
        {c.state!=="online"&&!c.paused&&<button className="btn sm pri" disabled={busy} onClick={()=>void load("retry")}>重新连接</button>}
      </div>
      {health.jobs.map(j=><div className="dh-line" key={j.id}>
        <span>{skillTitle(j.skill)} · {j.pending?"提交结果待核实":j.status==="running"?"执行中":j.status==="waiting"?"等你处理":"排队中"}<small>{ctx.today?.accounts.find(a=>a.id===j.accountId)?.handle}</small></span>
        <button className="plain" onClick={()=>ctx.trace(j.id)}>执行轨迹</button>
        {j.pending&&j.status==="failed"&&(review===j.id?<><span>请先核对原会话或作品，记录结果不会重发</span>
          <button className="btn sm" disabled={busy} onClick={()=>void reviewed(true)}>确认已提交</button>
          <button className="btn sm" disabled={busy} onClick={()=>void reviewed(false)}>确认未提交</button>
          <button className="plain" onClick={()=>check("")}>取消</button></>:<button className="btn sm" onClick={()=>check(j.id)}>核实结果</button>)}
      </div>)}
      {!p.cloud&&!c.paused&&c.state!=="mismatch"&&<Diagnose key={"diagnose-"+revision} serial={p.serial} manual={false}/>}
      <details><summary>商务提醒 · 已开启 {health.sources.filter(s=>s.business).length} 个应用</summary>
        <p>在本机检查询价、合作等关键词。只提醒你核对原应用，不保存通知正文，也不会自动回复。通知可能被系统合并或隐藏。</p>
        {Object.entries(apps).map(([pkg,name])=>{
          const src=health.sources.find(s=>s.app===pkg);
          return <div className="dh-line" key={pkg}><span>{name}<small>{src?.available===false?"无法读取通知，请检查系统权限":src?.at?"上次读取 "+stamp(src.at):src?.business?"等待首次检查":""}</small></span>
            <button className="btn sm" disabled={busy} aria-label={(src?.business?"关闭":"开启")+name+"商务提醒"} onClick={()=>void load(src?.business?"unwatch":"watch",pkg)}>{src?.business?"关闭":"开启"}</button>
          </div>
        })}
      </details>
      <DeviceSignals key={revision} ctx={ctx} phoneId={p.id} tick={tick}/>
    </>}
  </div>
}
