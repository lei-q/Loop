import {linkLabel} from "../ui/DeviceHealth";
import { useEffect, useState } from "react";
import type { Ctx, Nav } from "../LoopApp";
import { loop, type AppInfo, type PhoneApp, STATUS } from "../api";
import { views, packageOf, type View, type Selection } from "../operations";
import platforms from "../platforms.json";
import { AppIcon, platformName } from "../ui/Platform";
import { Browsers } from "./Browsers";
import { useViewState } from "../../../spaces/sdk";
import { BrowserAccount } from "./BrowserAccount";
import { isVerified } from "../browser";
import { AppBindings } from "./AppBindings";
import { AppKnowledgeButton } from "../ui/AppKnowledge";
import { getTransport, tauriTransport } from "../transport";
import { Accounts } from "./Accounts";
import { Phones } from "./Phones";
import { Icon } from "../ui/icons";
import { UserError } from "../ui/developerMode";

const searches: Partial<Record<View,string>> = {};
type Inventory = { apps?: PhoneApp[]; support?: AppInfo[]; locale?: string; error?: string };
type Props = {ctx: Ctx; view: View; selected: Selection; nav: Nav; tick: number};

export function Management({view, selected, ctx, nav, tick}: Props) {
  const {data:web,error:webError}=ctx.browser;
  const [q, setQ] = useViewState("query", searches[view]??"");
  const [searching,setSearching]=useViewState("searching",false);
  const target=searching?undefined:nav.id;
  const [version, setVersion] = useState(0);
  const [devices, setDevices] = useState<Record<string,Inventory>>({});
  const [states, setStates] = useState<Record<string,string>>({});
  const keys = JSON.stringify(ctx.phones.map(p=>[p.id,p.serial]));
  useEffect(() => {
    let active = true;
    loop.listDevices().then(list => {
      if (active) setStates(Object.fromEntries(list.map(d=>[d.serial,d.online ? "在线" : d.state==="unauthorized" ? "未授权" : "离线"])));
    }).catch(()=>{if(active) setStates({})});
    return ()=>{active=false};
  }, [keys, tick, version]);
  // Only scan packages when looking at apps. A failed scan must not imply "not installed".
  useEffect(() => {
    if (view !== "apps") return;
    let active = true;
    setDevices({});
    const queue = [...ctx.phones];
    const scan = async () => {
      while (active && queue.length) {
        const p = queue.shift()!;
        const result: Inventory = {};
        try { result.apps = await loop.phoneApps(p.id); }
        catch (e) { result.error = String(e); }
        if (!active) return;
        try {
          const info = await loop.phoneInfo(p.id);
          result.support = info.apps;
          result.locale = info.locale;
        } catch { /* no compatibility evidence */ }
        if (active) setDevices(old=>({...old,[p.id]:result}));
      }
    };
    void scan(); void scan();
    return ()=>{active=false};
  }, [view,keys,version]);
  const deviceFilter=view==="acct" && nav.focus==="device-accounts"?nav.phoneId:undefined;
  const accounts=(ctx.today?.accounts ?? []).filter(a=>!deviceFilter||a.phoneId===deviceFilter);
  const requested=target && view==="acct" ? ctx.identities.find(a=>a.id===target):undefined;
  const missing=!!target && (view==="acct" ? !requested : view==="phones" && !ctx.phones.some(p=>p.id===target));
  const standalone=deviceFilter?[]:web?.bindings.filter(b=>b.standalone)??[];
  const count=accounts.length+standalone.length;
  const query=deviceFilter&&!searching?"":q.trim().toLowerCase();
  const matches=(...parts:(string|undefined)[])=>parts.join(" ").toLowerCase().includes(query);
  const results=accounts.filter(a=>matches(a.handle,a.personaName,platformName(a.platform),ctx.phones.find(p=>p.id===a.phoneId)?.name,
    web?.bindings.find(b=>!b.standalone&&b.accountId===a.id)?.identity));
  const browserResults=standalone.filter(b=>matches(b.handle,b.identity,platformName(b.platform)));
  const devicesFound=ctx.phones.filter(p=>matches(p.name,p.model??"",p.city??"")||results.some(a=>a.phoneId===p.id));
  const bypass=!!target && !!query && !missing && (
    view==="acct"?![...results,...browserResults].some(a=>a.id===target):
    view==="phones"?!devicesFound.some(p=>p.id===target):view==="apps"&&!matches(platformName(target),packageOf(target))&&!results.some(a=>a.platform===target));
  const filtered=bypass?accounts:results;
  const independent=bypass?standalone:browserResults;
  const phoneMatches=bypass?ctx.phones:devicesFound;
  const installed = Object.values(devices).flatMap(d=>d.apps ?? []);
  const all = [...new Set([...accounts.map(a=>a.platform),...(web?.bindings??[]).map(b=>b.platform), ...(selected.app?.startsWith("app:") ? [selected.app] : []), ...platforms.filter(p=>installed.some(x=>x.package===p.package)).map(p=>p.id)])];
  const nameOf=(id:string)=>id.startsWith("app:") ? installed.find(x=>x.package===packageOf(id))?.name || "其他应用" : platformName(id);
  const matchedApps = new Set(all.filter(id=>bypass||matches(nameOf(id),packageOf(id))));
  const matchedAccounts = new Set(filtered);
  const bindings = accounts.filter(a=>matchedAccounts.has(a) || matchedApps.has(a.platform));
  const counts = new Map<string, number>();
  const browserRows=(web?.bindings??[]).filter(b=>matchedApps.has(b.platform)||matches(b.handle,b.identity,platformName(b.platform))||bindings.some(a=>a.id===b.accountId));
  for (const a of [...bindings,...browserRows.filter(b=>!bindings.some(a=>a.id===b.accountId))]) counts.set(a.platform, (counts.get(a.platform) ?? 0) + 1);
  const choices = all.map((id,index)=>({id,index,count:counts.get(id) ?? 0}))
    .filter(({id,count})=>matchedApps.has(id) || count);
  // The shared selection always has a default app. Only an explicit target filters the graph.
  const app = choices.find(option=>option.id===target)?.id;
  const members = app ? bindings.filter(a=>a.platform===app) : bindings;
  const phoneState = (id:string) => {
    const phone = ctx.phones.find(p=>p.id===id);
    if(phone?.linkState && phone.linkState!=="online")return linkLabel(phone.linkState);
    return phone?.waitingBack ? "连接中断" : states[phone?.serial ?? ""] ?? "连接待核实";
  };
  const open = (mode:View, id?:string) => {ctx.go({page:mode,id});};
  // A just-added account can arrive in the next snapshot after navigation.
  const currentAccount = target && view==="acct" ? filtered.find(a=>a.id===target) : filtered.find(a=>a.id===selected.account) ?? filtered[0];
  const currentPhone = target && view==="phones" ? phoneMatches.find(p=>p.id===target) : phoneMatches.find(p=>p.id===selected.phone) ?? phoneMatches[0];
  const switchView = (mode: View) => {
    if(mode===view)return;
    if(mode==="browser"){open("browser");return}
    const a = view==="acct" ? currentAccount : view==="apps" ? members.find(m=>m.id===selected.account) ?? members[0] :
      accounts.find(m=>m.phoneId===currentPhone?.id && m.id===selected.account) ?? accounts.find(m=>m.phoneId===currentPhone?.id);
    const device = view==="apps" && app ? ctx.phones.find(p=>devices[p.id]?.apps?.some(x=>x.package===packageOf(app))) : undefined;
    if (mode==="apps") {
      ctx.go({page:"apps",accountId:a?.id,phoneId:a?.phoneId});
      return;
    }
    if(mode==="phones")ctx.go({page:"phones",id:a?.phoneId??device?.id,accountId:a?.id});
    else open(mode, view==="browser"?ctx.identities.find(x=>x.id===selected.account)?.id:a?.id);
  };
  const addDevice = view==="phones";
  const scopeHint = view==="acct" ? count+" 个账号" : view==="browser" ? web?web.bindings.filter(isVerified).length+" 个已登录 · "+web.bindings.length+" 个已添加":"正在读取账号" :
    addDevice ? "设备状态与工作队列" : "绑定关系和安装状态";
  return <section className="management">
    <div className="manager-head">
      <div className="manager-context"><b>{views[view]}</b><small>{scopeHint}</small></div>
      <div className="seg" aria-label="管理视图">{(Object.keys(views) as View[]).map(v=>
        <button key={v} className={view===v?"on":""} aria-pressed={view===v} onClick={()=>switchView(v)}>{views[v]}</button>)}</div>
      <input type="search" placeholder="搜索账号、应用或设备" aria-label="搜索管理对象" value={q} onChange={e=>{setSearching(true);searches[view]=e.target.value;setQ(e.target.value)}}/>
      <span className="sp"/>
      {view==="apps" && <button className="btn sm" onClick={()=>setVersion(n=>n+1)}>刷新安装状态</button>}
      <button className="btn sm" onClick={()=>addDevice ? ctx.addPhone() : ctx.addAccount(view==="apps" ? selected.phone : deviceFilter,view==="apps" ? app : undefined)}><Icon name="plus" size={14}/> {addDevice ? "添加手机" : "添加账号"}</button>
    </div>
    {bypass && <div className="scope-note">已暂时显示指定对象 <button className="plain" onClick={()=>setSearching(true)}>恢复搜索「{q}」</button></div>}
    {deviceFilter && <div className="scope-note">{ctx.phones.find(p=>p.id===deviceFilter)?.name} · {count} 个账号 <button className="plain" onClick={()=>open("acct")}>查看全部账号</button></div>}
    <div className="manager-body">
    {missing ? <div data-missing-target className="page" role="status">
      {view==="acct" && !web && !webError ? "正在核对账号…" : webError && view==="acct" ? "无法核对浏览器身份，请重试" : "原对象已移除或暂不可用"}
      <button className="btn sm" onClick={ctx.refresh}>重新读取</button>
      <button className="btn sm" onClick={()=>open(view)}>查看全部{views[view]}</button>
    </div>:<>
    {view==="browser" && <Browsers ctx={ctx} adding={nav.tab==="add"} query={query} focus={nav.focus} accountId={nav.accountId} tick={tick}/>}
    {view==="acct" && !count && deviceFilter && <div className="page"><button className="btn" onClick={()=>ctx.addAccount(deviceFilter)}>为这部手机添加账号</button></div>}
    {view==="acct" && !count && !deviceFilter && <div className="page setup-gate">
      <h1>接入第一个账号</h1>
      <p>可以先查看手机和 App，接入账号后再查看内容和任务。</p>
      <button className="btn pri" onClick={()=>ctx.addAccount()}>添加第一个账号</button>
    </div>}
    {view==="acct" && !!count && !filtered.length && !independent.length && <p className="page dim">没有匹配的账号</p>}
    {view==="acct" && !!(filtered.length||independent.length) && <Accounts independent={independent} activeWeb={target} web={web} key={currentAccount?.id} ctx={ctx} id={currentAccount?.id} list={filtered} tick={tick} tab={nav.tab} focus={nav.focus} connection={phoneState(currentAccount?.phoneId ?? "")}/>}
    {view==="phones" && (phoneMatches.length ? <Phones ctx={ctx} accountId={searching?undefined:nav.accountId} id={currentPhone?.id} tab={nav.tab} tick={tick} visible={phoneMatches.map(p=>p.id)} connection={phoneState}/> : <p className="page dim">{ctx.phones.length ? "没有匹配的手机" : "添加手机后，可在这里查看连接状态和任务。"}</p>)}
    {view==="apps" && <div className="page app-view">
      {choices.length ? <AppBindings sites={web?.sites??[]} browserRows={browserRows.filter(b=>!app||b.platform===app)} ctx={ctx} choices={choices} active={app} visible={members} nameOf={nameOf}
        phoneState={phoneState} select={id=>ctx.go({page:"apps",id})}>
      {app && <>
        <h2 className="app-summary"><AppIcon id={app} name={nameOf(app)} size={28}/> {nameOf(app)}</h2>
        <BrowserAccount ctx={ctx} web={web} platform={app}/>
        {!!members.length && <h3>手机账号</h3>}
        {members.map(a=><div className="op-line" key={a.id}>
          <button className="plain account-link" onClick={()=>open("acct",a.id)}>{a.handle} </button>
          <button className="plain" onClick={()=>ctx.go({page:"phones",id:a.phoneId,accountId:a.id})}>{ctx.phones.find(p=>p.id===a.phoneId)?.name ?? a.phoneId} </button>
          {a.status!=="new" && a.status!=="ok" && <span className="dim">{a.statusNote || STATUS[a.status]}</span>}
          <span className="sp"/><button className="btn sm" onClick={()=>ctx.pip(a.phoneId)}>核实登录身份</button>
        </div>)}
        <h3>安装状态与可用流程</h3>
        <p className="dim">绑定记录与安装信息无法确认当前登录身份，操作前请查看手机。</p>
        {ctx.phones.map(p=>{
          const inv = devices[p.id], pkg = packageOf(app);
          const item = inv?.apps?.find(x=>x.package===pkg);
          const info = inv?.support?.find(x=>x.package===pkg);
          return <div className="op-line" key={p.id}>
            <button className="plain" onClick={()=>open("phones",p.id)}>{p.name} </button><small>{phoneState(p.id)}</small>
            <span>{inv?.error ? <UserError error={inv.error} /> : !inv ? "正在读取…" : !inv.apps ? "安装状态未知" : item ? "已安装 "+item.version : "未检测到"}</span>
            {item && <span className="dim">{info?.verified==null ? "版本未验证" : info.verified ? "版本已验证" : "版本待检查"} · {info?.skills.join("、") || "暂无匹配流程"}</span>}
            <span className="sp"/>
            {item && getTransport() === tauriTransport && <AppKnowledgeButton key={app+p.id} ctx={ctx} phone={p}
              app={item} locale={inv?.locale ?? ""} accounts={members.filter(a => a.phoneId === p.id)} accountId={nav.accountId}/>}
            <button className="btn sm" onClick={()=>ctx.go({page:"phones", id:p.id, tab:"apps"})}>应用管理</button>
          </div>;
        })}
      </>}
      </AppBindings> :
        <p className="dim">{!ctx.phones.length ? "添加手机后，即可检查 App 版本和安装状态。" :
          ctx.phones.some(p=>!devices[p.id]) ? "正在读取安装状态…" :
          ctx.phones.some(p=>devices[p.id]?.error) ? "部分手机无法读取安装状态，请检查连接后刷新。" : "暂无匹配的社媒应用"}</p>}
    </div>}
    </>}
    </div>
  </section>;
}
