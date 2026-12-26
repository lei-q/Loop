import { useEffect, useState } from "react";
import { browser, browserTime, type Binding, type WebControl, type WebWork } from "../browser";
import type { Ctx } from "../LoopApp";
import { platformName } from "./Platform";
import "./webWork.css";

const labels = {queued:"排队中",running:"执行中",held:"你在接管",paused:"已暂停",waiting:"需要你",done:"已完成",failed:"未完成",stopped:"已停止"};
export const liveWork = (w:WebWork) => !["done","stopped","failed"].includes(w.state);
type Step = { at:number; label:string; detail:string };

export function ResearchForm({ctx}:{ctx:Ctx}){
  const [goal,setGoal]=useState("");
  const [sources,setSources]=useState("");
  const [overseas,proxy]=useState(false);
  const [busy,pending]=useState(false);
  const [error,fail]=useState("");
  const entries=[...new Set(sources.trim().split(/\s+/).filter(Boolean))];
  const items=ctx.browser.data?.work?.filter(w=>w.platform==="web")??[];
  const ready=entries.length>0 && entries.length<=8 && goal.trim() && (!overseas||ctx.browser.data?.proxy);
  async function start(){
    if(!ready||busy)return;
    pending(true);fail("");
    try{
      await browser({op:"research",urls:entries,goal,overseas});
      setSources("");setGoal("");ctx.refresh();
    }catch(e){fail(String(e))}
    finally{pending(false)}
  }
  return <div className="ww-research">
    <details className="ww-form">
      <summary>研究公开网页</summary>
      <fieldset disabled={busy}>
        <textarea rows={2} aria-label="研究目标" placeholder="例如，逐页整理选题、发布时间和可见互动数据" value={goal} onChange={e=>setGoal(e.target.value)} maxLength={1200}/>
        <textarea rows={3} aria-label="公开网址" placeholder="每行一个公开 HTTPS 地址，最多 8 页" value={sources} onChange={e=>setSources(e.target.value)}/>
        <small>每页独立研究，不使用账号登录状态。请勿粘贴私人链接。可见内容会发给当前模型，完成或停止后关闭临时页面。</small>
        <div className="ww-controls">
          <select aria-label="研究网络" value={overseas?"global":"cn"} onChange={e=>proxy(e.target.value==="global")}>
            <option value="cn">国内直连</option><option value="global">海外代理</option>
          </select>
          <button className="btn pri sm" type="button" disabled={!ready||busy} onClick={start}>{busy?"正在检查网址…":"开始研究 · "+entries.length+" 页"}</button>
          {entries.length>8&&<span role="alert">请分批研究，每次最多 8 页</span>}
          {overseas&&!ctx.browser.data?.proxy&&<span role="alert">请先在网络设置中配置海外代理</span>}
        </div>
      </fieldset>
      {error&&<p role="alert">{error}</p>}
    </details>
    <WebTasks ctx={ctx} items={items.filter((w,i)=>liveWork(w)||i<3)}/>
  </div>
}

function Timeline({item}:{item:Pick<WebWork,"id"|"revision"|"stepCount">}) {
  const [steps,setSteps]=useState<Step[]>();
  const [cursor,seek]=useState(0);
  const [playing,play]=useState(false);
  const last=(steps?.length??0)-1;
  useEffect(()=>{
    if(!playing)return;
    if(cursor>=last){play(false);return}
    const timer=window.setTimeout(()=>seek(cursor+1),2400);
    return ()=>window.clearTimeout(timer);
  },[cursor,last,playing]);
  function go(index:number){play(false);seek(index)}
  const [error,fail]=useState("");
  const [retry,again]=useState(0);
  useEffect(()=>{
    let live=true;
    fail("");
    browser<Step[]>({op:"workSteps",id:item.id}).then(r=>{if(live)setSteps(r)}).catch(e=>{if(live)fail(String(e))});
    return ()=>{live=false};
  },[item.id,item.revision,item.stepCount,retry]);
  if(error)return <p role="alert">{error} <button type="button" className="plain" onClick={()=>again(retry+1)}>重试</button></p>;
  if(!steps)return <p role="status">正在读取步骤…</p>;
  if(!steps.length)return <small>暂无可查看的步骤</small>;
  const current=steps[cursor]??steps[0];
  return <>
    {last>0&&<div className="ww-replay">
      <div className="ww-controls">
        <button type="button" className="btn sm" disabled={cursor===0} onClick={()=>go(cursor-1)}>上一步</button>
        <button type="button" className="btn sm" onClick={()=>{if(cursor===last)seek(0);play(!playing)}}>{playing?"暂停回放":"回放步骤"}</button>
        <button type="button" className="btn sm" disabled={cursor===last} onClick={()=>go(cursor+1)}>下一步</button>
        <small>第 {cursor+1} / {steps.length} 步</small>
      </div>
      <input type="range" aria-label="回放进度" min={0} max={last} value={cursor} onChange={e=>go(Number(e.target.value))}/>
      <div aria-live="polite"><b>{current.label}</b> {current.detail}</div>
    </div>}
    <ol>{steps.map((s,i)=><li key={i} aria-current={i===cursor?"step":undefined}>
      <time>{browserTime(s.at)}</time>
      <div><button type="button" className="plain" onClick={()=>go(i)}>{s.label}</button> {s.detail}</div>
    </li>)}</ol>
  </>;
}

export function WebReceipt({id}:{id:string}) {
  const [open,expand]=useState(false);
  return <div className="ww ww-receipt">
    <button type="button" className="plain" aria-expanded={open} onClick={()=>expand(!open)}>{open?"收起网页依据":"查看网页依据与步骤"}</button>
    {open&&<Timeline item={{id,revision:0,stepCount:0}}/>}
  </div>
}

function Usage({item:w}:{item:WebWork}){
  const [now,tick]=useState(Date.now);
  useEffect(()=>{
    if(w.state!=="running")return;
    const timer=window.setInterval(()=>tick(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[w.state]);
  const ms=w.activeMs+(w.state==="running"?Math.max(0,now-w.updated):0);
  return <small>已执行 {Math.round(ms/1000)} 秒 · 模型费用 ¥{w.cost.toFixed(4)}</small>;
}

function Row({ctx,item:w}:{ctx:Ctx;item:WebWork}){
  const [busy,setBusy]=useState(false);
  const [open,expand]=useState(false);
  const [confirm,ask]=useState<"stop"|"hold">();
  const [notice,say]=useState("");
  const [error,fail]=useState("");
  useEffect(()=>ask(undefined),[w.revision]);
  async function act(control:WebControl){
    if(busy)return;
    setBusy(true);fail("");say("");ask(undefined);
    try{
      const msg=await browser<string|null>({op:"workControl",id:w.id,revision:w.revision,control});
      say(msg??"");
    }catch(e){fail(String(e))}
    finally{setBusy(false);ctx.refresh()}
  }
  const live=liveWork(w);
  const canContinue=["paused","waiting","held"].includes(w.state);
  return <article className="ww-row">
    <header><strong>{w.platform==="web"?"公开网页":platformName(w.platform)} · {w.handle}</strong>
      <span className={w.state==="waiting"?"ww-needed":""}>{labels[w.state]}</span>
      <time>{browserTime(w.updated)}</time>
    </header>
    <div>{w.goal}</div>
    <div className="ww-result">{w.state==="running"&&w.lastStep?w.lastStep:w.summary}</div>
    <small>浏览器 · {w.reason}</small>
    <div className="ww-controls">
      {confirm?<><span>{confirm==="hold"?"接管后 Loop 将暂停，交还时重新核对账号。":w.platform==="web"?"停止后关闭临时网页，保留已有记录。":"停止后不能继续此任务，保留已有记录。"}</span>
        <button type="button" className="btn sm" onClick={()=>ask(undefined)}>取消</button>
        <button type="button" className="btn sm pri" onClick={()=>act(confirm)}>{confirm==="hold"?"确认接管":"确认停止"}</button>
      </>:<>
        {canContinue&&<button type="button" className="btn pri sm" disabled={busy} onClick={()=>act("resume")}>{w.state==="held"?"交还并继续":"重新核对并继续"}</button>}
        {live&&w.state!=="queued"&&<button type="button" className="btn sm" disabled={busy} onClick={()=>act("view")}>查看现场</button>}
        {live&&w.state!=="held"&&w.state!=="queued"&&<button type="button" className="btn sm" disabled={busy} onClick={()=>ask("hold")}>接管网页</button>}
        {w.state==="running"&&<button type="button" className="plain" disabled={busy} onClick={()=>act("pause")}>暂停</button>}
        {live&&<button type="button" className="plain" disabled={busy} onClick={()=>ask("stop")}>停止</button>}
        <button type="button" className="plain" aria-expanded={open} onClick={()=>expand(!open)}>{open?"收起步骤":"执行步骤"} · {w.stepCount}</button>
      </>}
    </div>
    {busy&&<span role="status">处理中…</span>}
    {notice&&<p role="status">{notice}</p>}
    {error&&<p role="alert">{error}</p>}
    {open&&<><Usage item={w}/><Timeline item={w}/></>}
  </article>
}

export function WebTasks({ctx,items}:{ctx:Ctx;items:WebWork[]}){
  if(!items.length)return null;
  return <section className="ww" aria-label="网页任务"><strong>网页任务 · {items.length}</strong>
    {items.map(w=><Row key={w.id} ctx={ctx} item={w}/>)}
  </section>
}

export function WebTaskForm({ctx,binding,enabled}:{ctx:Ctx;binding:Binding;enabled:boolean}){
  const [goal,edit]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState("");
  const items=ctx.browser.data?.work?.filter(w=>w.binding===binding.id)??[];
  const live=items.some(liveWork);
  async function start(){
    if(busy||live||!goal.trim())return;
    setBusy(true);fail("");
    try{
      await browser({op:"workStart",request:{account:binding.accountId,goal:goal.trim(),purpose:"analytics",channel:"browser"}});
      edit("");ctx.refresh();
    }catch(e){fail(String(e))}
    finally{setBusy(false)}
  }
  return <>
    {!live&&<details className="ww-form">
      <summary>分析后台数据</summary>
      <textarea rows={2} value={goal} maxLength={1200} aria-label="网页任务目标" disabled={busy}
        placeholder="例如，查看近 7 天各作品的播放量，找出表现最好的 3 篇" onChange={e=>edit(e.target.value)}/>
      <small>在 {binding.handle} 的创作者后台只读操作。页面可见内容会发给当前模型分析。</small>
      <button type="button" className="btn pri sm" disabled={busy||!enabled||!goal.trim()} onClick={start}>{busy?"正在安排…":"开始分析"}</button>
      {error&&<p role="alert">{error}</p>}
    </details>}
    <WebTasks ctx={ctx} items={items.slice(0,3)}/>
  </>
}
