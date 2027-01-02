import {useState,useEffect,type CSSProperties} from "react";
import type {Ctx} from "../LoopApp";
import {browser,bindingStatus,browserTime,isVerified,sampleMetrics,type Site,type Binding} from "../browser";
import {BrowserMetrics} from "./BrowserMetrics";
import {AppIcon,platformName} from "../ui/Platform";
import {Sheet} from "../ui/Sheet";
import {LoginPanel} from "./LoginPanel";
import "./browsers.css";
import {WebTaskForm} from "../ui/WebWork";
import { DeveloperDetails } from "../ui/developerMode";

type Run = (fn:()=>Promise<string|void>)=>void;
const colors:Record<string,string>={
  xhs:"#fa435e",douyin:"#2dd9d0",bilibili:"#f778b5",channels:"#ffaf32",
  kuaishou:"#ff733f",weibo:"#ffc24b",zhihu:"#409bff",youtube:"#ff4747",
  tiktok:"#43d7df",instagram:"#ce72f6",x:"#afbecd",facebook:"#5187ff",
  threads:"#bbb6f1",linkedin:"#439fdb"
};

export function Browsers({ctx,focus,accountId,query="",onDismiss,adding}:{adding?:boolean;onDismiss?:()=>void;ctx:Ctx;tick:number;focus?:string;accountId?:string;query?:string}) {
  const [selected,select]=useState(focus??"");
  const [choice,choose]=useState<number>();
  const [network,setNetwork]=useState(false);
  const [filter,setFilter]=useState("全部");
  useEffect(()=>{select(focus??"");setNetwork(false);choose(undefined)},[focus,accountId,adding]);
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
    <DeveloperDetails error={error} label="查看技术信息" /></div>:<p className="page dim">正在读取浏览器设置…</p>;
  const proxy=draft??data.proxy;
  const save=()=>run(async()=>{await browser({op:"setProxy",value:proxy});setDraft(undefined);return "海外网络设置已更新"});

  const active=data.sites.find(s=>s.id===selected);
  const members=data.bindings.filter(b=>b.platform===selected);
  const next=Math.max(0,...members.map(b=>(b.profile??0)+1));
  const target=accountId?members.find(b=>b.accountId===accountId):members[0];
  const profile=choice??(adding||!target?next:target.profile??0);
  const binding=members.find(b=>(b.profile??0)===profile);
  const q=query.trim().toLowerCase();
  const cards=data.sites.flatMap(site=>{
    if((filter==="国内"&&site.global)||(filter==="海外"&&!site.global))return [];
    const group=data.bindings.filter(b=>b.platform===site.id);
    const entries:(Binding|undefined)[]=group.length?group:[undefined];
    return entries.filter(b=>[site.id,platformName(site.id),b?.handle,b?.identity].join(" ").toLowerCase().includes(q))
      .map(b=>({site,b,multiple:group.length>1}));
  });
  const online=cards.filter(({b})=>b&&isVerified(b));
  const attention=cards.filter(({b})=>b&&!isVerified(b));
  const linked=filter==="已登录"?online:filter==="需处理"?attention:filter==="未添加"?[]:[...online,...attention];
  const available=filter==="已登录"||filter==="需处理"?[]:cards.filter(({b})=>!b);
  const sections=[
    {label:"浏览器账号",rows:linked},
    {label:"未添加",rows:available},
  ].filter(section=>section.rows.length);
  const close=()=>{
    if(busy)return;
    select("");setNotice("");setConfirm("");setNetwork(false);
    if(onDismiss)onDismiss(); else if(focus)ctx.go({page:"browser",tab:ctx.nav.tab==="analyze"?"analyze":undefined});
  };
  const panel=network||!!(active?.global&&!data.proxy&&!binding);
  return <div className="web-env">
    {!onDismiss && <><div className="web-toolbar">
      <div className="seg" aria-label="平台筛选">
        {["全部","已登录","需处理","未添加","国内","海外"].map(k=><button key={k} aria-pressed={filter===k} className={filter===k?"on":""} onClick={()=>setFilter(k)}>{k}</button>)}
      </div>
      <span className="sp"/>
      <button className="btn sm" onClick={()=>setNetwork(true)}>网络设置 · {data.proxy?"海外代理已配置":"海外待配置"}</button>
      <button className="btn gh sm" onClick={ctx.refresh}>刷新列表</button>
    </div>
    {ctx.nav.tab==="analyze"&&<div className="card op-block">
      <b>分析已有账号</b>
      <p>{online.length?"打开账号读取创作者数据，核对采集时间和指标。":"选择平台，登录并核对身份，再读取创作者数据。添加账号不会自动发布。"}</p>
      <div className="row2">
        <button className="plain" onClick={()=>ctx.go({page:"first",tab:"read"})}>返回选择目标</button>
        {!!online.length&&ctx.installed.includes("ops")&&<button className="btn sm" onClick={()=>ctx.go({page:"space",id:"ops"})}>查看运营数据</button>}
      </div>
    </div>}
    {!data.installed && <p role="alert">未找到 Chrome 或 Edge。安装后请刷新，手机任务不受影响。</p>}
    {!sections.length&&<p className="dim">没有匹配的平台或账号，请更换筛选条件。</p>}
    {sections.map(({label,rows})=><section key={label} className="web-collection" aria-label={label}>
      <h3>{label==="未添加"?<>未添加<small>{rows.length}</small></>:<>
        {filter!=="需处理"&&<>已登录<small>{online.length}</small></>}
        {filter!=="已登录"&&attention.length>0&&<>需处理<small>{attention.length}</small></>}
        <em>按最近一次核验显示</em>
      </>}</h3>
      <div className={"web-deck"+(label==="未添加"?" web-available":"")}>
        {rows.map(({site,b,multiple})=><BrowserCard key={b?.id??site.id} site={site} binding={b}
          multiple={multiple} needsProxy={site.global&&!data.proxy}
          open={()=>{choose(b?.profile??0);select(site.id);setNotice("")}}/>)}
      </div>
    </section>)}
    </>}
    {panel?<Sheet icon="⚙" title="浏览器环境" width={620} sub="国内环境不使用浏览器代理，海外环境使用独立代理。系统 VPN 仍可能改变实际出口地区。" onClose={close}>
      <fieldset className="web-settings" disabled={busy}>
        {notice&&<p role="status">{notice}</p>}
        {[false,true].map(global=>{
          const sites=data.sites.filter(s=>s.global===global);
        const count=data.bindings.filter(b=>sites.some(s=>s.id===b.platform)).length;
        const key=global?"global":"cn";
        const running=data.running?.[key];
        return <section className="web-region" key={key}>
          <header><strong>{global?"海外环境":"国内环境"}</strong><span>{global?data.proxy?"独立代理":"未配置代理":"本地直连"} · 已关联 {count} 个账号{running?" · 运行中":""}</span>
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
      sub={(active.global?"海外代理":"国内直连")+" · 登录环境 "+(profile+1)} onClose={close}>
      <fieldset className="web-settings" disabled={busy}>
        {notice&&<p role="status">{notice}</p>}
        {!!members.length && <div className="web-actions">
          <label>登录账号　<select aria-label="切换登录账号" value={profile} onChange={e=>{choose(Number(e.target.value));setNotice("")}}>
            {members.map(b=><option key={b.id} value={b.profile??0}>{b.handle} · {b.identity} · 环境 {(b.profile??0)+1}</option>)}
            <option value={next}>＋ 添加其他账号</option>
          </select></label>
        </div>}
        {binding?.valid && <WebTaskForm key={binding.id} ctx={ctx} binding={binding} enabled={data.installed&&(!active.global||!!data.proxy)}/>}
        <SiteDetail profile={profile} onSaved={()=>choose(profile)} key={active.id+":"+profile+":"+binding?.id} site={active} ctx={ctx} binding={binding} enabled={data.installed&&(!active.global||!!data.proxy)} initial={focus===active.id&&!target?accountId:undefined} run={run}/>
      </fieldset>
    </Sheet>}
  </div>
}

function BrowserCard({site,binding:b,multiple,needsProxy,open}:{
  site:Site;binding?:Binding;multiple:boolean;needsProxy:boolean;open:()=>void;
}){
  const name=platformName(site.id);
  const network=site.global?"海外":"国内";
  const sample=b?.samples[0];
  const values=sampleMetrics(sample);
  const status=b?(isVerified(b)?"已登录":bindingStatus(b)):"未添加";
  const number=String((b?.profile??0)+1).padStart(2,"0");
  const account=b?.standalone?b.handle:b?.identity;
  const title=b?[name,b.handle,b.identity,status,b.checkedAt?"核验于 "+new Date(b.checkedAt).toLocaleString():"",sample?.scope,
    ...values.map(([key,v])=>key+" "+v)].filter(Boolean).join(" · "):name;
  return <button className="web-card" aria-label={name+"浏览器"+(multiple?" · "+account+" · 环境 "+number:"")}
    aria-description={title} title={title} data-linked={!!b} data-warning={b&&!isVerified(b)}
    style={{"--tone":colors[site.id]??"#84aaff"} as CSSProperties} onClick={open}>
    {b?<><span className="web-card-top"><strong>{name}</strong><span>{status}</span></span>
      <span className="web-art" aria-hidden="true">
        <i>{site.id==="xhs"?"RED":site.id.toUpperCase()}</i>
        <AppIcon id={site.id} size={68}/><b>✦</b><small>№ {number}</small>
      </span>
      <strong className="web-name">{account}</strong>
      <span className="web-id">{network} · {b.standalone?(b.handle===b.identity?"独立账号":b.identity):"关联 "+b.handle}</span>
      {values.length?<span className="web-numbers">{values.slice(0,2).map(([k,v])=><span key={k}><small>{k}</small><b>{v}</b></span>)}</span>
        :<span className="web-unsampled">{b.sampleNote||"暂无采集数据"}</span>}
      <span className="web-foot"><span>{sample?browserTime(sample.at)+" 采集":b.checkedAt?browserTime(b.checkedAt)+" 核验":"尚未核验"}</span><b>{isVerified(b)?"管理":"处理"} ↗</b></span>
    </>:<>
      <AppIcon id={site.id} size={36}/>
      <span><strong>{name}</strong><small>{network} · {needsProxy?"配置代理":"添加账号"}</small></span>
      <b aria-hidden="true">＋</b>
    </>}
  </button>
}

function SiteDetail({site,ctx,binding:b,enabled,run,initial,profile,onSaved}:{profile:number;onSaved:()=>void;site:Site;initial?:string;binding?:Binding;enabled:boolean;ctx:Ctx;run:Run}){
  const [mode,setMode]=useState<"monitor"|"login"|"data"|"remove"|"associate"|"separate"|"">("");
  const [phoneId,setPhoneId]=useState("");
  const available=(ctx.today?.accounts??[]).filter(a=>a.platform===site.id && !ctx.browser.data?.bindings.some(b=>b.accountId===a.id));
  const [separateName,setSeparateName]=useState("");
  const [metrics,setMetrics]=useState<Record<string,string>>({});
  const [scope,setScope]=useState("");
  const platform=site.id;
  const name=platformName(platform);
  const sample=b?.samples[0];
  if(!b)return <LoginPanel {...{site,ctx,initial,enabled,run,profile,onSaved}}/>;
  const reviewXhs=platform==="xhs"&&b.standalone&&b.health==="mismatch";
  const login=()=>run(async()=>{await browser({op:"open",platform,profile});setMode("login")});
  return <>
    {!mode && <>
    <div className="web-actions">
      <span><b>{b.standalone?b.handle:b.identity}</b><br/>{b.standalone?"独立浏览器账号 · "+b.identity:"关联的手机账号 · "+b.handle}</span>
      {b.valid&&<button className="btn sm" disabled={!enabled} onClick={()=>run(async()=>{await browser({op:"analytics",id:b.id});setMetrics({});setMode("data")})}>读数据</button>}
      {!reviewXhs&&<button className="btn sm" disabled={!enabled} onClick={login}>打开后台</button>}
      {b.standalone&&available.length>0&&<button className="btn sm" disabled={!enabled} onClick={()=>{setPhoneId("");setMode("associate")}}>关联手机账号</button>}
      {!b.standalone&&<button className="btn sm" onClick={()=>{setSeparateName("");setMode("separate")}}>分为两个账号</button>}
      <button className="btn sm gh" onClick={()=>setMode("remove")}>{b.standalone?"移除":"解绑"}</button>
    </div>
    {b && <div className="web-monitor">
      <BrowserMetrics binding={b}/>
      <div className="web-actions">
        <span role={b.alert?"alert":undefined}>{reviewXhs
          ? "官网显示的小红书号与此环境保存的「"+b.identity+"」不同，网页操作已暂停。如果改过小红书号，请核对后更新。"
          : b.health==="mismatch"
          ? "当前网页登录与此环境保存的「"+b.identity+"」不同，网页操作已暂停。"+(b.standalone?"独立账号无需与手机一致。":"")+"请切回原账号后点「立即检查」，或选择「添加其他账号」。"
          : b.detail||"尚未核验"}{b.checkedAt?" · "+new Date(b.checkedAt).toLocaleString():""}</span>
        {reviewXhs&&<button className="btn sm pri" disabled={!enabled} onClick={login}>核对小红书号</button>}
        {b.alert && <button className="btn sm" onClick={()=>run(()=>browser({op:"acknowledge",id:b.id,alert:b.alert!}))}>知道了</button>}
        {b.valid && <button className="btn sm" disabled={!enabled} onClick={()=>run(()=>browser({op:"check",id:b.id}))}>立即检查</button>}
      </div>
      <button className="plan-link" onClick={()=>setMode("monitor")}>
        <span>登录检查和数据采集</span><small>{b.intervalMin?"已开启":"已关闭"}</small><span>›</span>
      </button>
    </div>}
    </>}
    {mode && <div className="web-panel">
      {mode==="monitor" && <>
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
      </>}
      {mode==="login"&&<LoginPanel {...{site,ctx,initial,enabled,run,profile}} binding={b} onSaved={()=>{onSaved();setMode("")}}/>}
      {mode==="associate"&&b.standalone&&<>
        <p>浏览器登录的是 {name} · {b.identity}。确认手机上也是这个账号后再关联，两个来源的采集记录都会保留。</p>
        <label>手机账号<select value={phoneId} onChange={e=>setPhoneId(e.target.value)}>
          <option value="">选择同一个账号</option>
          {available.map(a=><option key={a.id} value={a.id} disabled={["bad","paused"].includes(a.status)}>{a.handle} · {ctx.phones.find(p=>p.id===a.phoneId)?.name??a.phoneId}{["bad","paused"].includes(a.status)?" · 暂不可用":""}</option>)}
        </select></label>
        <button className="btn pri" disabled={!available.some(a=>a.id===phoneId&&!["bad","paused"].includes(a.status))} onClick={()=>run(async()=>{
          await browser({op:"associate",id:b.id,account:phoneId});
          onSaved();setMode("");ctx.toast("已关联手机账号，保留原有采集记录");
          if(ctx.nav.page==="acct")ctx.go({page:"acct",id:phoneId});
          return "已关联手机账号";
        })}>身份一致，确认关联</button>
      </>}
      {mode==="separate"&&!b.standalone&&<>
        <p>浏览器账号 {b.identity} 将独立显示，保留网页采集记录和检查设置。手机账号 {b.handle} 保持不变。请先处理已有的浏览器排期和待确认任务。</p>
        <label>浏览器账号备注（可选）<input maxLength={60} value={separateName} placeholder={b.identity} onChange={e=>setSeparateName(e.target.value)}/></label>
        <button className="btn pri" onClick={()=>run(async()=>{await browser({op:"separate",id:b.id,handle:separateName.trim()||b.identity});onSaved();setMode("");return "浏览器账号已独立显示"})}>确认分开</button>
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
      <button className="btn sm gh" onClick={()=>setMode("")}>返回</button>
    </div>}

  </>
}
