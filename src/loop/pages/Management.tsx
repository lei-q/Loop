import { useEffect, useState } from "react";
import type { Ctx, Nav } from "../LoopApp";
import { loop, type AppInfo, type PhoneApp, STATUS } from "../api";
import { views, packageOf, type View, type Selection } from "../operations";
import platforms from "../platforms.json";
import { AppIcon, platformName } from "../ui/Platform";
import { useBrowser } from "../browser";
import { BrowserAccount } from "./BrowserAccount";
import { AppBindings } from "./AppBindings";
import { Accounts } from "./Accounts";
import { Phones } from "./Phones";
import { Icon } from "../ui/icons";

type Inventory = { apps?: PhoneApp[]; support?: AppInfo[]; error?: string };
type Props = {ctx: Ctx; view: View; selected: Selection; nav: Nav; tick: number};

export function Management({view, selected, ctx, nav, tick}: Props) {
  const {data:web}=useBrowser(tick,view==="apps"||view==="acct");
  const [q, setQ] = useState("");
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
        try { result.support = (await loop.phoneInfo(p.id)).apps; } catch { /* no compatibility evidence */ }
        if (active) setDevices(old=>({...old,[p.id]:result}));
      }
    };
    void scan(); void scan();
    return ()=>{active=false};
  }, [view,keys,version]);
  const accounts = ctx.today?.accounts ?? [];
  const needle = q.trim().toLowerCase();
  const matches = (...parts: (string|undefined)[]) => parts.join(" ").toLowerCase().includes(needle);
  const filtered = accounts.filter(a=>matches(a.handle, a.personaName,platformName(a.platform),ctx.phones.find(p=>p.id===a.phoneId)?.name));
  const standalone=web?.bindings.filter(b=>b.standalone)??[];
  const independent=standalone.filter(b=>matches(b.handle,b.identity,platformName(b.platform)));
  const count=accounts.length+standalone.length;
  const phoneMatches = ctx.phones.filter(p=>matches(p.name,p.model ?? "",p.city ?? "") || filtered.some(a=>a.phoneId===p.id));
  const installed = Object.values(devices).flatMap(d=>d.apps ?? []);
  const all = [...new Set([...standalone.map(b=>b.platform),...accounts.map(a=>a.platform), ...(selected.app?.startsWith("app:") ? [selected.app] : []), ...platforms.filter(p=>installed.some(x=>x.package===p.package)).map(p=>p.id)])];
  const nameOf=(id:string)=>id.startsWith("app:") ? installed.find(x=>x.package===packageOf(id))?.name || "其他应用" : platformName(id);
  const matchedApps = new Set(all.filter(id=>matches(nameOf(id),packageOf(id))));
  const matchedAccounts = new Set(filtered);
  const bindings = accounts.filter(a=>matchedAccounts.has(a) || matchedApps.has(a.platform));
  const counts = new Map<string, number>();
  for (const a of [...bindings,...independent]) counts.set(a.platform, (counts.get(a.platform) ?? 0) + 1);
  const choices = all.map((id,index)=>({id,index,count:counts.get(id) ?? 0}))
    .filter(({id,count})=>matchedApps.has(id) || count);
  // The shared selection always has a default app. Only an explicit target filters the graph.
  const app = choices.find(option=>option.id===nav.id)?.id;
  const members = app ? bindings.filter(a=>a.platform===app) : bindings;
  const phoneState = (id:string) => {
    const phone = ctx.phones.find(p=>p.id===id);
    return phone?.waitingBack ? "连接中断" : states[phone?.serial ?? ""] ?? "连接待核实";
  };
  const open = (mode:View, id?:string) => {setQ("");ctx.go({page:mode,id});};
  const currentAccount = filtered.find(a=>a.id===selected.account) ?? filtered[0];
  const currentPhone = phoneMatches.find(p=>p.id===selected.phone) ?? phoneMatches[0];
  const switchView = (mode: View) => {
    const a = view==="acct" ? currentAccount : view==="apps" ? members.find(m=>m.id===selected.account) ?? members[0] :
      accounts.find(m=>m.phoneId===currentPhone?.id && m.id===selected.account) ?? accounts.find(m=>m.phoneId===currentPhone?.id);
    const device = view==="apps" && app ? ctx.phones.find(p=>devices[p.id]?.apps?.some(x=>x.package===packageOf(app))) : undefined;
    if (mode==="apps") {
      setQ("");
      ctx.go({page:"apps",accountId:a?.id,phoneId:a?.phoneId});
      return;
    }
    open(mode,mode==="acct" ? a?.id : a?.phoneId ?? device?.id);
  };
  const addDevice = view==="phones" && nav.tab!=="browser";
  const scopeHint = view === "acct" ? count+" 个账号" : view === "phones" ? nav.tab==="browser"?"独立账号与手机关联":"管理执行环境、连接状态和身份归属" : "点选 App 查看绑定关系和安装状态";
  return <section className="management">
    <div className="manager-head">
      <div className="manager-context"><b>{view==="phones"&&nav.tab==="browser"?"浏览器账号":views[view]}</b><small>{scopeHint}</small></div>
      <div className="seg" aria-label="管理视图">{(Object.keys(views) as View[]).map(v=>
        <button key={v} className={view===v?"on":""} aria-pressed={view===v} onClick={()=>switchView(v)}>{views[v]}</button>)}</div>
      <input type="search" placeholder="搜索账号、应用或设备" aria-label="搜索管理对象" value={q} onChange={e=>setQ(e.target.value)}/>
      <span className="sp"/>
      {view==="apps" && <button className="btn sm" onClick={()=>setVersion(n=>n+1)}>刷新安装状态</button>}
      <button className="btn sm" onClick={()=>addDevice ? ctx.addPhone() : ctx.addAccount(view==="apps" ? selected.phone : undefined)}><Icon name="plus" size={14}/> {addDevice ? "添加手机" : "添加账号"}</button>
    </div>
    <div className="manager-body">
    {view==="acct" && !count && <div className="page setup-gate">
      <h1>接入第一个账号</h1>
      <p>可以先查看手机和 App，接入账号后再查看内容和任务。</p>
      <button className="btn pri" onClick={()=>ctx.addAccount()}>添加第一个账号</button>
    </div>}
    {view==="acct" && !!count && !filtered.length && !independent.length && <p className="page dim">没有匹配的账号</p>}
    {view==="acct" && !!(filtered.length||independent.length) && <Accounts independent={independent} activeWeb={nav.id} web={web} key={currentAccount?.id} ctx={ctx} id={currentAccount?.id} list={filtered} tick={tick} tab={nav.tab} focus={nav.focus} connection={phoneState(currentAccount?.phoneId ?? "")}/>}
    {view==="phones" && (phoneMatches.length || nav.tab==="browser" ? <Phones ctx={ctx} query={needle} focus={nav.focus} accountId={nav.accountId} id={currentPhone?.id} tab={nav.tab} tick={tick} visible={phoneMatches.map(p=>p.id)} connection={phoneState}/> : <p className="page dim">{ctx.phones.length ? "没有匹配的手机" : "添加手机后，可在这里查看连接状态和任务。"}</p>)}
    {view==="apps" && <div className="page app-view">
      {choices.length ? <AppBindings web={web} ctx={ctx} choices={choices} active={app} visible={members} nameOf={nameOf}
        phoneState={phoneState} select={id=>ctx.go({page:"apps",id})}/> :
        <p className="dim">{!ctx.phones.length ? "添加手机后，即可检查 App 版本和安装状态。" :
          ctx.phones.some(p=>!devices[p.id]) ? "正在读取安装状态…" :
          ctx.phones.some(p=>devices[p.id]?.error) ? "部分手机无法读取安装状态，请检查连接后刷新。" : "暂无匹配的社媒应用"}</p>}
      {app && <>
        <h2 className="app-summary"><AppIcon id={app} name={nameOf(app)} size={28}/> {nameOf(app)}</h2>
        <BrowserAccount ctx={ctx} web={web} platform={app}/>
        {!!members.length && <h3>绑定账号</h3>}
        {members.map(a=><div className="op-line" key={a.id}>
          <button className="plain account-link" onClick={()=>open("acct",a.id)}>{a.handle} </button>
          <button className="plain" onClick={()=>ctx.go({page:"phones",id:a.phoneId,accountId:a.id})}>{ctx.phones.find(p=>p.id===a.phoneId)?.name ?? a.phoneId} </button>
          <span className="dim">{a.statusNote || STATUS[a.status] || a.status}</span>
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
            <span title={inv?.error}>{!inv ? "正在读取…" : !inv.apps ? "安装状态未知" : item ? "已安装 "+item.version : "未检测到"}</span>
            {item && <span className="dim">{info?.verified==null ? "版本未验证" : info.verified ? "版本已验证" : "版本待检查"} · {info?.skills.join("、") || "暂无匹配流程"}</span>}
            <span className="sp"/><button className="btn sm" onClick={()=>ctx.go({page:"phones", id:p.id, tab:"apps"})}>应用管理</button>
          </div>;
        })}
      </>}
    </div>}
    </div>
  </section>;
}
