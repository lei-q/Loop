import {useState,useRef,useEffect} from "react";
import type {Ctx} from "../LoopApp";
import {browser,useBrowser,type Site,type Binding} from "../browser";
import {AppIcon,platformName} from "../ui/Platform";
import "./browsers.css";

type Run = (fn:()=>Promise<string|void>)=>void;

export function Browsers({ctx,tick,focus,accountId}:{ctx:Ctx;tick:number;focus?:string;accountId?:string}) {
  const {data,error}=useBrowser(tick);
  const [busy,setBusy]=useState(false);
  const [draft,setDraft]=useState<string>();
  const [confirm,setConfirm]=useState("");
  const [notice,setNotice]=useState("");
  const run:Run=async fn=>{
    if(busy)return;
    setBusy(true);setConfirm("");setNotice("");
    try {setNotice(await fn()||"")}
    catch(e){ctx.toast(String(e),true)}
    finally{setBusy(false);ctx.refresh()}
  };
  if(!data)return error?<div className="page"><p role="alert">浏览器设置读取失败，请重试。如刚更新 LOOP，请重启桌面端。</p>
    <button className="btn sm" onClick={()=>ctx.refresh()}>重新读取</button>
    <details><summary>错误详情</summary><p>{error}</p></details></div>:<p className="page dim">正在读取浏览器设置…</p>;
  const proxy=draft??data.proxy;
  const save=()=>run(async()=>{await browser({op:"setProxy",value:proxy});setDraft(undefined);return "海外网络设置已更新"});
  return <div className="web-env">
    <header><span>选择手机账号 → 登录官网 → 返回检测页面，核对身份后关联。每个平台限一个账号。</span>
      <button className="btn sm gh" onClick={()=>ctx.refresh()}>刷新状态</button>
    </header>
    {!data.installed && <p role="alert">未找到 Chrome 或 Edge，安装后请刷新。手机任务不受影响。</p>}
    {notice && <p role="status">{notice}</p>}
    <fieldset disabled={busy}>
      {[false,true].map(global=>{
        const sites=data.sites.filter(x=>x.global===global);
        const count=data.bindings.filter(b=>sites.some(s=>s.id===b.platform)).length;
        const key=global?"global":"cn";
        const running=data.running?.[key];
        return <section className="pnl" key={key}>
          <header><strong>{global?"海外环境":"国内环境"}</strong><span>{global?data.proxy?"独立代理":"未配置代理":"本地直连"} · 已关联 {count} 个平台{running?" · 运行中":""}</span>
            {running && (confirm===key?<><span>将暂停此环境的定时检查并关闭所有窗口，未保存内容可能丢失</span><button className="btn sm" onClick={()=>run(()=>browser({op:"close",global}))}>确认关闭</button><button className="btn sm gh" onClick={()=>setConfirm("")}>取消</button></>:<button className="btn sm gh" onClick={()=>setConfirm(key)}>关闭环境</button>)}
          </header>
          {global && <details open={!data.proxy}>
            <summary>网络设置</summary>
            <p>仅海外环境使用，断开后不切换直连。HTTP 或 HTTPS 认证请在浏览器中完成，SOCKS5 仅支持免认证。</p>
            <div className="web-actions">
              <input value={proxy} aria-label="海外代理地址" autoComplete="off" placeholder="http://服务器:端口" onChange={e=>{setDraft(e.target.value);setConfirm("")}}/>
              <button className="btn sm pri" disabled={proxy===data.proxy} onClick={()=>data.proxy?setConfirm("proxy"):save()}>保存</button>
              <button className="btn sm" disabled={!data.proxy||proxy!==data.proxy} onClick={()=>run(()=>browser<string>({op:"testProxy"}))}>测试连接</button>
            </div>
            {confirm==="proxy" && <div className="web-actions">更换代理会关闭海外窗口，请先核对未完成的发布。<button className="btn sm" onClick={save}>确认更改</button><button className="btn sm" onClick={()=>setConfirm("")}>取消</button></div>}
          </details>}
          {sites.map(site=><SiteRow key={site.id+":"+(focus===site.id?accountId??"selected":"")} focused={focus===site.id} initial={focus===site.id?accountId:undefined} {...{site,ctx,run}} enabled={data.installed&&(!global||!!data.proxy)} binding={data.bindings.find(b=>b.platform===site.id)}/>)}
        </section>
      })}
    </fieldset>
  </div>
}

function SiteRow({site,ctx,binding:b,enabled,run,focused,initial}:{site:Site;focused:boolean;initial?:string;binding?:Binding;enabled:boolean;ctx:Ctx;run:Run}){
  const [mode,setMode]=useState<"login"|"data"|"remove"|"">("");
  const [picked,pick]=useState(initial??"");
  const row=useRef<HTMLElement>(null);
  useEffect(()=>{if(focused)row.current?.scrollIntoView({block:"center"})},[focused]);
  const [identity,setIdentity]=useState("");
  const [hint,setHint]=useState("");
  const [metrics,setMetrics]=useState<Record<string,string>>({});
  const [scope,setScope]=useState("");
  const platform=site.id;
  const accounts=(ctx.today?.accounts??[]).filter(a=>a.platform===platform);
  const account=picked?accounts.find(a=>a.id===picked):accounts.length===1?accounts[0]:undefined;
  const eligible=account && !["paused","bad"].includes(account.status);
  const name=platformName(platform);
  const open=()=>run(async()=>{await browser({op:"open",platform});setIdentity("");setHint("");setMode("login")});
  const sample=b?.samples[0];
  return <article ref={row} aria-label={name+"浏览器"} className={focused?"web-focused":undefined}>
    <div className="web-actions"><AppIcon id={platform}/><b>{name}</b>
      {b?<span>{b.valid?b.handle+" · "+b.identity:"原账号发生变化，请解绑"}</span>:accounts.length?
        <select aria-label={name+"手机账号"} value={account?.id??""} onChange={e=>{pick(e.target.value);setIdentity("");setHint("")}}>
          <option value="" disabled>选择要关联的手机账号</option>
          {accounts.map(a=><option key={a.id} value={a.id} disabled={["paused","bad"].includes(a.status)}>
            {a.handle} · {ctx.phones.find(p=>p.id===a.phoneId)?.name}{["paused","bad"].includes(a.status)?" · 暂不可用":""}
          </option>)}
        </select>:<span>还没有手机账号</span>}
      {b?.valid && <button className="btn sm" disabled={!enabled} onClick={()=>run(async()=>{await browser({op:"analytics",id:b.id});setMetrics({});setMode("data")})}>读数据</button>}
      {b && <button className="btn sm gh" onClick={()=>setMode("remove")}>解绑</button>}
      {accounts.length||b?<button className="btn sm" disabled={!enabled||(!b&&!eligible)} onClick={open}>{b?"打开后台":"登录并关联"}</button>
        :ctx.phones.length?<button className="btn sm" onClick={()=>ctx.addAccount(ctx.phones.find(p=>p.region===(site.global?"gl":"cn"))?.id,platform)}>添加手机账号</button>
        :<button className="btn sm" onClick={()=>ctx.addPhone()}>先添加手机</button>}
    </div>
    {b && <div className="web-monitor">
      <div className="web-actions">
        <span role={b.alert?"alert":undefined}>{b.detail||"尚未核验"}{b.checkedAt?" · "+new Date(b.checkedAt).toLocaleString():""}</span>
        {b.alert && <button className="btn sm" onClick={()=>run(()=>browser({op:"acknowledge",id:b.id,alert:b.alert!}))}>知道了</button>}
        {b.valid && <button className="btn sm" disabled={!enabled} onClick={()=>run(()=>browser({op:"check",id:b.id}))}>立即检查</button>}
      </div>
      <details open={b.intervalMin>0||undefined}>
        <summary>登录检查和数据采集 · {b.intervalMin?"已开启":"已关闭"}</summary>
        <p>开启后，Loop 运行时会自动打开独立浏览器，检查登录、采集创作者概览并查找近 7 天的作品链接。自动样本保留 90 天。登录异常会在 Loop 内提醒。</p>
        <div className="web-actions">
          <label htmlFor={"interval-"+platform}>检查频率</label>
          <select id={"interval-"+platform} aria-label={name+"检查频率"} value={b.intervalMin}
            onChange={e=>{const minutes=Number(e.target.value);run(()=>browser({op:"schedule",id:b.id,minutes}))}}>
            <option value="0">关闭</option>
            {[30,60,180,360,1440].map(min=><option key={min} value={min} disabled={!enabled||!b.valid}>
              {min===30?"每 30 分钟":min===1440?"每天":"每 "+min/60+" 小时"}
            </option>)}
          </select>
          {b.intervalMin>0 && <button className="btn sm" disabled={!enabled||!b.valid} onClick={()=>run(async()=>{await browser({op:"collect",id:b.id});return "已保存到社媒运营概览"})}>立即采集</button>}
        </div>
        {b.intervalMin>0 && <p>下次检查 · {b.nextCheck?new Date(b.nextCheck).toLocaleString():"即将开始"}</p>}
        {b.sampleNote && <p>{b.sampleNote}{b.lastSample?" · 最近成功 "+new Date(b.lastSample).toLocaleString():""}</p>}
      </details>
    </div>}
    {mode && <div className="web-panel">
      {mode==="login" && <>
        <p>请在打开的官网完成登录，核对平台账号与手机身份一致。检测到唯一账号标识后才能关联。</p>
        <div className="web-actions">
          <button className="btn sm" onClick={()=>run(async()=>{setIdentity("");setHint("");const v=await browser<{identity:string}>({op:"probe",platform});setIdentity(v.identity);setHint("已识别 "+v.identity)})}>检测页面</button>
          {b && hint}
          {!b && account && <>
            <span>手机账号 {account.handle}</span>
            <input aria-label={name+"账号标识"} placeholder="请先检测页面" readOnly value={identity}/>
            <button className="btn sm pri" disabled={!identity.trim()||!eligible} onClick={()=>run(async()=>{await browser({op:"bind",platform,identity,account:account.id});setMode("");setIdentity("");return name+" · "+account.handle+" 已关联浏览器"})}>身份一致，关联</button>
          </>}
        </div>
      </>}
      {mode==="remove" && b && <div className="web-actions">解除关联会删除该绑定的数据样本并使旧排期失效。请另在官网退出登录。<button className="btn sm" onClick={()=>run(async()=>{await browser({op:"unbind",id:b.id});setMode("")})}>确认解绑</button></div>}
      {mode==="data" && b && <>
        <p>请在打开的后台标签页核对 {b.identity}，选择账号概览或具体作品，再读取页面可见指标。</p>
        <button className="btn sm" onClick={()=>run(async()=>{const m=await browser<Record<string,string>>({op:"read",id:b.id});setMetrics(m);if(!Object.keys(m).length)throw Error("未识别数据，请检查登录状态和页面中的指标")})}>读取当前页</button>
        {!!Object.keys(metrics).length && <>
          <p>取消勾选识别错误的指标。</p>
          <div className="web-actions">{Object.entries(metrics).map(([k,v])=><label key={k}><input type="checkbox" checked onChange={()=>setMetrics(Object.fromEntries(Object.entries(metrics).filter(([key])=>key!==k)))}/>{k} {v}</label>)}</div>
          <div className="web-actions"><input value={scope} placeholder="作品名或账号概览、统计周期" aria-label="数据范围" onChange={e=>setScope(e.target.value)} maxLength={120}/>
            <button disabled={!scope.trim()} className="btn sm pri" onClick={()=>run(async()=>{await browser({op:"save",id:b.id,metrics,scope});setMetrics({});setScope("");return "已保存到社媒运营概览"})}>核对并保存</button></div>
        </>}
        {sample && <p>最近一次 · {sample.scope} · {new Date(sample.at).toLocaleString()} · {Object.entries(sample.metrics).map(([k,v])=>k+" "+v).join(" / ")}</p>}
      </>}
      <button className="btn sm gh" onClick={()=>setMode("")}>收起</button>
    </div>}
  </article>
}
