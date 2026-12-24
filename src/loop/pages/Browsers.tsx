import {useState,useEffect,type CSSProperties} from "react";
import type {Ctx} from "../LoopApp";
import {browser,bindingStatus,type Site,type Binding} from "../browser";
import {AppIcon,platformName} from "../ui/Platform";
import {Sheet} from "../ui/Sheet";
import {LoginPanel} from "./LoginPanel";
import "./browsers.css";

type Run = (fn:()=>Promise<string|void>)=>void;
const colors:Record<string,string>={
  xhs:"#fa435e",douyin:"#2dd9d0",bilibili:"#f778b5",channels:"#ffaf32",
  kuaishou:"#ff733f",weibo:"#ffc24b",zhihu:"#409bff",youtube:"#ff4747",
  tiktok:"#43d7df",instagram:"#ce72f6",x:"#afbecd",facebook:"#5187ff",
  threads:"#bbb6f1",linkedin:"#439fdb"
};

export function Browsers({ctx,focus,accountId,query="",onDismiss}:{onDismiss?:()=>void;ctx:Ctx;tick:number;focus?:string;accountId?:string;query?:string}) {
  const [selected,select]=useState(focus??"");
  const [network,setNetwork]=useState(false);
  const [filter,setFilter]=useState("全部");
  useEffect(()=>{select(focus??"");setNetwork(false)},[focus,accountId]);
  const {data,error}=ctx.browser;
  const [busy,setBusy]=useState(false);
  const [draft,setDraft]=useState<string>();
  const [confirm,setConfirm]=useState("");
  const [notice,setNotice]=useState("");
  const run:Run=async fn=>{
    if(busy)return;
    setBusy(true);setConfirm("");setNotice("");
    try {setNotice(await fn()||"")}
    catch(e){setNotice(String(e));ctx.toast(String(e),true)}
    finally{setBusy(false);ctx.refresh()}
  };
  if(!data)return error?<div className="page"><p role="alert">浏览器设置读取失败，请重试。如刚更新 LOOP，请重启桌面端。</p>
    <button className="btn sm" onClick={()=>ctx.refresh()}>重新读取</button>
    <details><summary>错误详情</summary><p>{error}</p></details></div>:<p className="page dim">正在读取浏览器设置…</p>;
  const proxy=draft??data.proxy;
  const save=()=>run(async()=>{await browser({op:"setProxy",value:proxy});setDraft(undefined);return "海外网络设置已更新"});

  const active=data.sites.find(s=>s.id===selected);
  const binding=data.bindings.find(b=>b.platform===selected);
  const matches=data.sites.filter(s=>{
    const b=data.bindings.find(x=>x.platform===s.id);
    if(filter==="已添加"&&!b||filter==="国内"&&s.global||filter==="海外"&&!s.global)return false;
    return [s.id,platformName(s.id),b?.handle,b?.identity].join(" ").toLowerCase().includes(query);
  });
  const close=()=>{
    if(busy)return;
    select("");setNotice("");setConfirm("");setNetwork(false);
    if(onDismiss)onDismiss(); else if(focus)ctx.go({page:"browser"});
  };
  const panel=network||!!(active?.global&&!data.proxy&&!binding);
  return <div className="web-env">
    {!onDismiss && <><div className="web-toolbar">
      <div className="seg" aria-label="平台筛选">
        {["全部","已添加","国内","海外"].map(k=><button key={k} aria-pressed={filter===k} className={filter===k?"on":""} onClick={()=>setFilter(k)}>{k}{k==="已添加"?" "+data.bindings.length:""}</button>)}
      </div>
      <span className="sp"/>
      <button className="btn sm" onClick={()=>setNetwork(true)}>网络设置 · {data.proxy?"海外代理已配置":"海外待配置"}</button>
      <button className="btn gh sm" onClick={ctx.refresh}>刷新状态</button>
    </div>
    {!data.installed && <p role="alert">未找到 Chrome 或 Edge。安装后请刷新，手机任务不受影响。</p>}
    {!matches.length&&<p className="dim">没有匹配的平台，请更换筛选条件。</p>}
    <div className="web-deck">
      {matches.map(site=>{
        const b=data.bindings.find(x=>x.platform===site.id);
        const name=platformName(site.id);
        const needsProxy=site.global&&!data.proxy;
        return <button key={site.id} className="web-card" aria-label={name+"浏览器"} data-linked={!!b} data-warning={!!b&&(!b.valid||b.health!=="online")}
          style={{"--tone":colors[site.id]} as CSSProperties} onClick={()=>{select(site.id);setNotice("")}}>
          <span className="web-card-top"><small>{site.global?"海外":"国内"}</small><span>{b?bindingStatus(b):needsProxy?"待配置":"未添加"}</span></span>
          <span className="web-art"><span className="web-orbit"/><AppIcon id={site.id} size={46}/></span>
          <strong>{name}</strong>
          <span className="web-name">{b?(b.standalone?b.handle:b.identity):needsProxy?"需要海外代理":ctx.today?.accounts.some(a=>a.platform===site.id)?"可关联手机账号":"独立浏览器"}</span>
          <span className="web-cta">{b?"管理账号":needsProxy?"配置代理":"＋ 添加账号"}</span>
        </button>
      })}
    </div>
    </>}
    {panel?<Sheet icon="⚙" title="浏览器环境" width={620} sub="国内直连，海外仅使用独立代理。" onClose={close}>
      <fieldset className="web-settings" disabled={busy}>
        {notice&&<p role="status">{notice}</p>}
        {[false,true].map(global=>{
          const sites=data.sites.filter(s=>s.global===global);
        const count=data.bindings.filter(b=>sites.some(s=>s.id===b.platform)).length;
        const key=global?"global":"cn";
        const running=data.running?.[key];
        return <section className="web-region" key={key}>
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

        </section>
        })}
        {active&&<button className="btn" disabled={!data.proxy} onClick={()=>{setNetwork(false);setNotice("")}}>继续添加{platformName(active.id)}</button>}
      </fieldset>
    </Sheet>:active&&<Sheet icon={<AppIcon id={active.id} size={28}/>} title={platformName(active.id)+" · "+(binding?"管理账号":"添加账号")} width={560}
      sub={(active.global?"海外代理":"国内直连")+" · 每个平台仅一个浏览器账号"} onClose={close}>
      <fieldset className="web-settings" disabled={busy}>
        {notice&&<p role="status">{notice}</p>}
        <SiteDetail key={active.id+":"+binding?.id} site={active} ctx={ctx} binding={binding} enabled={data.installed&&(!active.global||!!data.proxy)} initial={focus===active.id?accountId:undefined} run={run}/>
      </fieldset>
    </Sheet>}
  </div>
}

function SiteDetail({site,ctx,binding:b,enabled,run,initial}:{site:Site;initial?:string;binding?:Binding;enabled:boolean;ctx:Ctx;run:Run}){
  const [mode,setMode]=useState<"login"|"data"|"remove"|"separate"|"">("");
  const [separateName,setSeparateName]=useState("");
  const [metrics,setMetrics]=useState<Record<string,string>>({});
  const [scope,setScope]=useState("");
  const platform=site.id;
  const name=platformName(platform);
  const sample=b?.samples[0];
  if(!b)return <LoginPanel {...{site,ctx,initial,enabled,run}}/>;
  return <>
    <div className="web-actions">
      <span><b>{b.standalone?b.handle:b.identity}</b><br/>{b.standalone?"独立浏览器账号 · "+b.identity:"关联的手机账号 · "+b.handle}</span>
      {b.valid&&<button className="btn sm" disabled={!enabled} onClick={()=>run(async()=>{await browser({op:"analytics",id:b.id});setMetrics({});setMode("data")})}>读数据</button>}
      <button className="btn sm" disabled={!enabled} onClick={()=>run(async()=>{await browser({op:"open",platform});setMode("login")})}>打开后台</button>
      {!b.standalone&&<button className="btn sm" onClick={()=>{setSeparateName("");setMode("separate")}}>分为两个账号</button>}
      <button className="btn sm gh" onClick={()=>setMode("remove")}>{b.standalone?"移除":"解绑"}</button>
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

      {mode==="login"&&<LoginPanel {...{site,ctx,initial,enabled,run}} binding={b}/>}
      {mode==="separate"&&!b.standalone&&<>
        <p>浏览器账号 {b.identity} 将独立显示，保留网页采集记录和检查设置。手机账号 {b.handle} 保持不变。请先处理已有的浏览器排期和待确认任务。</p>
        <label>浏览器账号备注（可选）<input maxLength={60} value={separateName} placeholder={b.identity} onChange={e=>setSeparateName(e.target.value)}/></label>
        <button className="btn pri" onClick={()=>run(async()=>{await browser({op:"separate",id:b.id,handle:separateName.trim()||b.identity});setMode("");return "浏览器账号已独立显示"})}>确认分开</button>
      </>}
      {mode==="remove" && b && <div className="web-actions">{b.standalone?"移除浏览器账号":"解除关联"}会删除该绑定的数据样本并使旧排期失效。请另在官网退出登录。<button className="btn sm" onClick={()=>run(async()=>{await browser({op:"unbind",id:b.id});setMode("")})}>{b.standalone?"确认移除":"确认解绑"}</button></div>}
      {mode==="data" && b && <>
        <p>请在{platform==="xhs"?"创作服务平台首页":platform==="weibo"?"微博个人主页":"打开的后台标签页"}核对 {b.identity}，等指标加载完成后读取。{["xhs","weibo"].includes(platform)?"主页显示的是当前累计数据。":""}</p>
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

  </>
}
