import { useViewState } from "../sdk";
import { useEffect, useState } from "react";
import type { SpaceProps, SpaceAccount as AccountView, CalItem, LiveView, PostRow, SkillCard } from "../sdk";
import { fans, hhmm, schedText, signed, STATUS, ago, dateTimeLabel } from "./format";
import "./style.css";

type IconName = "upload" | "chat" | "database" | "spark" | "clock" | "arrowRight";
const ICON: Record<string, IconName> = { publish: "upload", reply_comments: "chat", read_stats: "database", warmup: "spark", morning_check: "clock" };
function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const content = name === "upload" ? <><path d="M10 13V3.5M6.5 7l3.5-3.5L13.5 7M4 12.5v3h12v-3" /></>
    : name === "chat" ? <><path d="M3 5.5A2.5 2.5 0 0 1 5.5 3h9A2.5 2.5 0 0 1 17 5.5v5A2.5 2.5 0 0 1 14.5 13H9l-4.5 4v-4.2A2.5 2.5 0 0 1 3 10.5z" /><path d="M6.5 7.5h7M6.5 10h4" /></>
    : name === "database" ? <><ellipse cx="10" cy="5" rx="6" ry="2.5" /><path d="M4 5v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5M4 10v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-5" /></>
    : name === "clock" ? <><circle cx="10" cy="10" r="7" /><path d="M10 6v4l2.5 1.5" /></>
    : name === "arrowRight" ? <><path d="M3.5 10h12" /><path d="m11 5.5 4.5 4.5-4.5 4.5" /></>
    : <path d="m10 2 1.5 6.5L18 10l-6.5 1.5L10 18l-1.5-6.5L2 10l6.5-1.5z" />;
  return <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{content}</svg>;
}

type Ops = Required<Pick<SpaceProps, "accounts" | "devices" | "analytics" | "skills" | "comments" | "tasks" | "insights" | "monitor" | "navigation" | "calendar" | "refresh" | "toast">>;

export default function Operations(props: SpaceProps) {
  const { accounts, devices, analytics, skills, comments, tasks, insights, monitor, navigation, calendar, refresh, toast } = props;
  if (!accounts || !devices || !analytics || !skills || !comments || !tasks || !insights || !monitor || !navigation || !calendar) {
    return <p>运营空间缺少所需能力，请检查空间清单或更新宿主。</p>;
  }
  const ctx: Ops = { accounts, devices, analytics, skills, comments, tasks, insights, monitor, navigation, calendar, refresh, toast };
  return <Overview extra={props.browserAccounts} ctx={ctx} name={props.manifest.name} tab={props.tab} tick={props.revision} />;
}

function Overview({ ctx, name, tab, tick, extra=[] }: { extra?:SpaceProps["browserAccounts"]; ctx: Ops; name: string; tab?: string; tick: number }) {
  const { accounts } = ctx;
  const legacy: Record<string, string> = { acct: "accounts", ct: "overview", strategy: "overview", review: "overview", cal: "plan", tpl: "automation", live: "attention" };
  const requested=legacy[tab??""]??tab??"overview";
  const valid=["overview","accounts","monitor","plan","automation","attention"].includes(requested);
  const [t, setT] = useViewState("ops.tab",valid?requested:"overview");
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [allLive, setLive] = useState<LiveView[]>([]);
  useEffect(() => { ctx.analytics.live().then(setLive).catch(e => ctx.toast(String(e), true)); }, [tick]);
  useEffect(() => { ctx.skills.list().then(setSkills).catch(e => ctx.toast(String(e), true)); }, [tick]);
  const live = allLive.filter(l => accounts.some(a => a.id === l.accountId));
  const activeSkills = skills.filter(s => s.accounts.length);
  const runs = skills.reduce((sum, s) => sum + s.runs30d, 0);
  const ok = skills.reduce((sum, s) => sum + s.ok30d, 0);
  const followers = accounts.some(a => a.followers != null) ? accounts.reduce((sum, a) => sum + (a.followers ?? 0), 0) : null;
  const delta = accounts.some(a => a.delta != null) ? accounts.reduce((sum, a) => sum + (a.delta ?? 0), 0) : null;
  const pending = live.reduce((sum, item) => sum + item.comments.filter(c => c.status === "pending").length, 0);
  const risk = accounts.filter(a => a.status === "bad" || (a.delta != null && a.delta < 0));
  const nav = (next: string) => setT(next);
  return (
    <div className="space-layout ops-space ops-redesign">
      <header className="space-header">
        <div className="space-heading">
          <h1>{name}</h1>
          <p>{!valid&&"原页签已移除 · "}手机账号 · {new Set(accounts.map(a => a.personaName)).size} 个人设 · {accounts.length} 个账号</p>
        </div>
        <button className="btn pri" onClick={() => ctx.tasks.create(undefined, "pub")}><Icon name="upload" size={17}/> 发布内容</button>
        <nav className="space-nav ops-nav" aria-label="运营空间导航">
          {[["overview", "总览"], ["accounts", "全部账号 · 横向对比"], ["monitor", "数据监测"], ["plan", "运营计划"], ["automation", "托管设置"], ["attention", "异常与机会"]].map(([key, label]) => (
            <button key={key} aria-current={t === key ? "page" : undefined} onClick={() => nav(key)}>
              {label}{key === "attention" && !!live.length && <span className="space-count">{live.length}</span>}
            </button>
          ))}
        </nav>
      </header>
      {t!=="accounts" && t!=="automation" && <div className="ops-metrics">
        <Metric label="账号状态" value={`${accounts.length - risk.length} / ${accounts.length}`} note={risk.length ? `${risk.length} 个需要关注` : "全部稳定"} tone={risk.length ? "warn" : "ok"} />
        <Metric label="粉丝总量" value={fans(followers)} note={`约 24h ${signed(delta)}`} />
        <Metric label="Loop 正在托管" value={`${activeSkills.length} 个流程`} note={activeSkills.length ? "账号正在按计划执行" : "还没有日常托管流程"} />
        <Metric label="近 30 天执行" value={runs ? `${Math.round((ok / runs) * 100)}%` : "—"} note={runs ? `${runs} 次运行 · ${ok} 次成功` : "还没有运行记录"} tone={runs && ok / runs < .8 ? "warn" : "ok"} />
      </div>}
      <main className="ops-body" key={t}>
        {t === "overview" && [...accounts,...extra].some(a=>a.browser?.samples.length) && <details className="card" style={{padding:16,marginBottom:14}}>
          <summary style={{cursor:"pointer"}}>浏览器补充数据 · 按账号及统计周期查看</summary>
          <p className="dim">包含定时采集和手动核对的网页指标。与手机采样分开展示，未标明周期的数据请到官网核对。</p>
          {[...accounts,...extra].map(a=>a.browser?.samples.map((sample,i)=><div key={a.id+i} style={{marginTop:12}}>
            <b>{a.platformName} · {a.handle} · {sample.scope}</b> <small>{sample.automatic?"自动采集":"手动核对"} · {new Date(sample.at).toLocaleString()}</small>
            <div>{Object.entries(sample.metrics).map(([key,v])=>key+" "+v).join("　")}</div>
          </div>))}
        </details>}
        {t === "overview" && <Dashboard ctx={ctx} accounts={accounts} skills={skills} pending={pending} risk={risk} onOpen={nav} />}
        {t === "monitor" && <Monitoring ctx={ctx} accounts={accounts} skills={skills} />}
        {t === "accounts" && <AccountStrategies ctx={ctx} accounts={accounts} />}
        {t === "plan" && <Plan ctx={ctx} accounts={accounts} tick={tick} />}
        {t === "automation" && <>{ctx.tasks.routines}<details><summary>查看单项流程与历史成功率</summary><WorkflowView ctx={ctx} skills={skills} /></details></>}
        {t === "attention" && <Live ctx={ctx} live={live} accounts={accounts} reload={() => ctx.analytics.live().then(setLive)} />}
      </main>
    </div>
  );
}

function Metric({ label, value, note, tone }: { label: string; value: string; note: string; tone?: "ok" | "warn" }) {
  return <div className={`ops-metric ${tone ?? ""}`}><span>{label}</span><strong>{value}</strong><small>{note}</small></div>;
}

function Monitoring({ ctx, accounts, skills }: { ctx: Ops; accounts: readonly AccountView[]; skills: SkillCard[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<MonitorDraft>({ focus: "followers", hours: 24, collect: true, target: null });
  const plans = ctx.monitor.plans;
  const supported = (a: AccountView) => skills.some(s => s.id === `${a.platform}.read_stats`);
  const monitored = accounts.filter(a => plans.some(p => p.accountId === a.id && p.enabled && p.collect));
  const openEditor = (a: AccountView) => {
    const p = plans.find(x => x.accountId === a.id);
    setEditing(a.id);
    setDraft({ focus: p?.focus || "followers", hours: p?.hours || 24, collect: p && p.goal !== a.goal ? false : p?.collect ?? true, target: p?.target ?? null });
  };
  const save = async (a: AccountView) => {
    setBusy(a.id);
    try {
      await ctx.monitor.configure({ accountId: a.id, revision: plans.find(p => p.accountId === a.id)?.revision ?? 0, ...draft, goal: a.goal ?? "", enabled: true });
      ctx.toast(`${a.handle} 已开启数据监测`);
      setEditing(null);
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(null); }
  };
  const lastReview = (accountId: string) => ctx.monitor.reviews.filter(r => r.accountId === accountId).sort((a, b) => b.at - a.at)[0];
  return <section className="ops-monitoring">
    <div className="ops-section-intro"><div><h2>账号数据监测</h2><p>Loop 会按账号计划读取数据，形成快照，生成复盘，再把变化带回总览和今天。</p></div></div>
    <div className="ops-monitor-flow"><span>账号</span><span>绑定手机</span><span>读数据流程</span><span>数据快照</span><span>复盘与建议</span></div>
    <div className="ops-monitor-summary"><strong>{monitored.length} / {accounts.length}</strong><span>个账号已开启自动采集</span><button className="plain" onClick={() => accounts.find(a => !monitored.some(x => x.id === a.id)) && openEditor(accounts.find(a => !monitored.some(x => x.id === a.id))!)}>优先配置未开启账号</button></div>
    <div className="ops-monitor-list">{accounts.map(a => {
      const p = plans.find(x => x.accountId === a.id);
      const canCollect = supported(a);
      const review = lastReview(a.id);
      const freshAt = Math.max(a.followersAt ?? 0, review?.readAt ?? 0);
      const active = !!p?.enabled && !!p?.collect;
      return <article className={`ops-monitor-card ${active ? "active" : ""}`} key={a.id}>
        <div className="ops-monitor-card-head"><div className="ops-account-top"><span className="ops-avatar">{a.handle.replace(/^@/, "").slice(0, 1) || "号"}</span><span><button className="account-link ops-account-link" onClick={() => ctx.navigation.account(a.id)}>{a.handle}</button><small>{a.personaName} · {a.platformName}</small></span></div><span className={`ops-state ${active ? "good" : canCollect ? "warn" : ""}`}>{active ? "持续采集中" : p?.enabled ? "仅已有快照" : p ? "已暂停" : canCollect ? "未开启" : "待接入"}</span></div>
        <div className="ops-monitor-meta"><span>手机 <b>{ctx.devices.find(d => d.id === a.phoneId)?.name ?? "未关联"}</b></span><span>最近数据 <b>{freshAt ? ago(freshAt) : "暂无"}</b></span><span>频率 <b>{p?.hours ? `每 ${p.hours} 小时` : "未设置"}</b></span></div>
        {!canCollect && <div className="ops-monitor-blocked">当前平台还没有可用的持续采集流程。账号仍可在账号页管理，人设和平台表现会在采集能力接入后进入这里。</div>}
        {p?.reason && <div className="ops-monitor-blocked">{p.reason}</div>}
        {review && <div className="ops-monitor-prompt">{review.strategy} {review.runId && ctx.monitor.trace && <button className="plain" onClick={()=>ctx.monitor.trace?.(review.runId!)}>查看采集记录</button>}</div>}
        {canCollect && !active && !p?.reason && <div className="ops-monitor-prompt">开启后，Loop 才能持续记录粉丝、内容表现和变化趋势。</div>}
        {editing === a.id && canCollect && <div className="ops-monitor-editor">
          {!a.goal ? <div className="ops-monitor-check">
            <button className="btn sm pri" onClick={() => ctx.navigation.account(a.id, "ov")}>去账号概况设置目标</button>
            <button className="btn sm" onClick={() => setEditing(null)}>取消</button>
          </div> : <>
            {p && p.goal !== a.goal && <small className="ops-monitor-check">账号目标已改为「{a.goal}」，请重新确认采集授权。</small>}
            <label>重点观察<select value={draft.focus} onChange={e => setDraft({ ...draft, focus: e.target.value })}><option value="followers">粉丝增长</option><option value="engagement">互动表现</option><option value="comments">评论反馈</option><option value="saves">收藏意愿</option></select></label>
            <label>采集频率<select value={draft.hours} onChange={e => setDraft({ ...draft, hours: Number(e.target.value) })}>{[12, 24, 48, 72, 168].map(h => <option key={h} value={h}>{h === 168 ? "每周" : `每 ${h} 小时`}</option>)}</select></label>
            <label className="ops-monitor-check"><input type="checkbox" checked={draft.collect} onChange={e => setDraft({ ...draft, collect: e.target.checked })} />允许每轮使用绑定手机读取数据</label>
            <div className="row2 ops-monitor-check"><button className="btn sm pri" disabled={busy === a.id} onClick={() => save(a)}>{busy === a.id ? "保存中…" : "保存并开启"}</button><button className="btn sm" onClick={() => setEditing(null)}>取消</button></div>
          </>}
        </div>}
        {editing !== a.id && <div className="row2"><button className="btn sm pri" disabled={!canCollect} onClick={() => openEditor(a)}>{active ? "调整监测" : "开启数据监测"}</button><button className="btn sm" onClick={() => ctx.navigation.account(a.id)}>查看账号</button><button className="btn sm gh" onClick={() => ctx.navigation.previewPhone(a.phoneId)}>看手机</button></div>}
      </article>;
    })}</div>
    {accounts.length === 0 && <div className="ops-empty-callout"><div><b>还没有账号</b><small>先到账号页添加账号，运营空间才能接收数据。</small></div></div>}
  </section>;
}

type MonitorDraft = { focus: string; hours: number; collect: boolean; target: number | null };

function Dashboard({ ctx, accounts, skills, pending, risk, onOpen }: { ctx: Ops; accounts: readonly AccountView[]; skills: SkillCard[]; pending: number; risk: AccountView[]; onOpen: (tab: string) => void }) {
  const [items, setItems] = useState<CalItem[]>([]);
  useEffect(() => { ctx.calendar(new Date(new Date().setHours(0, 0, 0, 0)).getTime()).then(setItems).catch(() => setItems([])); }, [ctx, accounts.length]);
  const monitored = accounts.filter(a => ctx.monitor.plans.some(p => p.accountId === a.id && p.enabled && p.collect));
  const supported = accounts.filter(a => skills.some(s => s.id === `${a.platform}.read_stats`));
  const attention = [
    ...risk.map(a => ({ key: a.id, kind: "account", title: a.status === "bad" ? `${a.handle} 登录或账号状态异常` : `${a.handle} 近 24 小时表现下滑`, detail: a.statusNote || `粉丝 ${signed(a.delta)}`, action: () => ctx.navigation.account(a.id) })),
    ...(pending ? [{ key: "comments", kind: "comment", title: `${pending} 条监测到的评论等待确认`, detail: "今天页会保留具体草稿和发送动作", action: () => ctx.insights.today() }] : []),
  ];
  const planned = items.filter(x => x.at >= Date.now()).slice(0, 5);
  const managed = skills.filter(s => s.accounts.length).slice(0, 4);
  return <div className="ops-dashboard">
    <section className={`ops-monitor-callout ${monitored.length === accounts.length && accounts.length ? "ready" : ""}`}><div className="ops-monitor-callout-icon"><Icon name="database" size={18}/></div><div><h2>{monitored.length === accounts.length && accounts.length ? "数据监测已覆盖全部账号" : `还有 ${Math.max(0, accounts.length - monitored.length)} 个账号没有持续数据`}</h2><p>{supported.length ? `已接入采集流程的账号 ${supported.length} 个。开启后，数据会进入快照、复盘和下一步建议。` : "当前空间还没有可用的持续采集流程，先查看账号和手机绑定状态。"}</p></div><button className="btn pri" onClick={() => onOpen("monitor")}>{monitored.length ? "查看数据状态" : "开启数据监测"}</button></section>
    <div className="ops-dashboard-grid">
      <section className={`ops-panel ops-attention-panel ${attention.length ? "has-attention" : ""}`}>
        <div className="ops-panel-head"><h2>{attention.length ? `${attention.length} 件需要关注` : "目前没有需要介入的事项"}</h2><button className="plain" onClick={() => ctx.insights.today()}>去今天</button></div>
        {attention.length ? <div className="ops-attention-list">{attention.slice(0, 4).map(item => <button key={item.key} className="ops-attention-row" onClick={item.action}><span className={`ops-status-dot ${item.kind}`} /><span><b>{item.title}</b><small>{item.detail}</small></span><Icon name="arrowRight" size={15}/></button>)}</div> : <div className="ops-empty-callout"><span className="pd ok" /><div><b>Loop 正在照看账号</b><small>异常、待确认事项和失败任务会出现在“今天”。</small></div></div>}
        {attention.length > 4 && <button className="btn sm" onClick={() => ctx.insights.today()}>查看全部 {attention.length} 件</button>}
      </section>
      <section className="ops-panel ops-plan-panel">
        <div className="ops-panel-head"><h2>未来 7 天的运营计划</h2><button className="plain" onClick={() => onOpen("plan")}>查看计划</button></div>
        <div className="ops-plan-list">{planned.length ? planned.map((item, i) => <button key={`${item.accountId}-${item.at}-${i}`} onClick={() => ctx.navigation.calendarItem(item)}><span className="ops-plan-date">{dateTimeLabel(item.at)}</span><span><b>{item.title || item.kind}</b><small>{accounts.find(a => a.id === item.accountId)?.handle ?? "账号"}</small></span></button>) : <div className="ops-empty"><b>还没有接下来 7 天的安排</b><small>可以从账号页的工作安排，或对话中交给 Loop。</small></div>}</div>
      </section>
    </div>
    <section className="ops-panel">
      <div className="ops-panel-head"><h2>账号动态</h2><button className="plain" onClick={() => onOpen("accounts")}>横向对比</button></div>
      <div className="ops-account-grid">{accounts.map(a => <button key={a.id} className="ops-account-card" onClick={() => ctx.navigation.account(a.id)}><div className="ops-account-top"><span className="ops-avatar">{a.handle.replace(/^@/, "").slice(0, 1) || "号"}</span><span><b>{a.handle}</b><small>{a.personaName} · {a.platformName}</small></span><span className={`ops-state ${a.status === "bad" || (a.delta ?? 0) < 0 ? "warn" : a.status === "hot" ? "good" : ""}`}>{a.status === "bad" ? "需关注" : a.status === "hot" ? "增长中" : "稳定"}</span></div><div className="ops-account-numbers"><strong>{fans(a.followers)}</strong><span className={(a.delta ?? 0) < 0 ? "down" : "up"}>{signed(a.delta)}</span></div><small className="ops-account-note">{a.statusNote || a.goal || "查看账号目标和运行安排"}</small></button>)}</div>
    </section>
    <div className="ops-dashboard-grid bottom">
      <section className="ops-panel"><div className="ops-panel-head"><h2>托管中的流程</h2><button className="plain" onClick={() => onOpen("automation")}>管理托管</button></div>{managed.length ? <div className="ops-managed-list">{managed.map(s => <div key={s.id}><span className="ic3"><Icon name={ICON[s.id.split(".").pop() ?? ""] ?? "spark"} size={16}/></span><span><b>{s.title}</b><small>{s.accounts.length} 个账号 · {s.runs30d ? `成功率 ${Math.round(s.ok30d / s.runs30d * 100)}%` : "还没运行"}</small></span><span className="ops-running">{s.schedule || "按需"}</span></div>)}</div> : <div className="ops-empty"><b>还没有自动托管</b><small>从“托管设置”选择一个流程交给 Loop。</small></div>}</section>
      <section className="ops-panel ops-guidance"><h2>{risk.length ? "先恢复风险账号，再继续扩大执行" : "继续用数据安排下一轮"}</h2><p>{risk.length ? "账号状态或趋势出现异常时，先确认登录和设备，再判断是否需要调整内容策略。" : "运营空间用于做长期判断，今天页用于处理当前待确认事项。"}</p><div className="row2"><button className="btn sm pri" onClick={() => onOpen(risk.length ? "accounts" : "plan")}>{risk.length ? "查看风险账号" : "查看运营计划"}</button><button className="btn sm" onClick={() => accounts[0] && ctx.insights.discuss(accounts[0].id, "讨论运营方向", "来自运营空间总览的策略讨论")}>和 Loop 讨论</button></div></section>
    </div>
  </div>;
}

type CompareLens = "all" | "platform" | "persona" | "region" | "topic";

function AccountStrategies({ ctx, accounts }: { ctx: Ops; accounts: readonly AccountView[] }) {
  const [lens, setLens] = useViewState<CompareLens>("ops.lens","all");
  const [selected, setSelected] = useViewState("ops.group","all");
  const [posts, setPosts] = useState<PostRow[]>([]);
  useEffect(() => { let live=true; ctx.analytics.posts().then(rows=>{if(live)setPosts(rows)}).catch(()=>{});return ()=>{live=false}; }, [ctx.analytics.posts, accounts]);
  const lensMeta: Record<CompareLens, { label: string; help: string }> = {
    all: { label: "全部账号", help: "按近 24 小时粉丝净变化排序" },
    platform: { label: "按平台", help: "看同一平台上不同人设账号的表现" },
    persona: { label: "按人设", help: "看同一人设在不同平台的表现" },
    region: { label: "按区域", help: "看国内和海外账号的整体差异" },
    topic: { label: "按主题", help: "看同一题材在不同平台和区域的表现" },
  };
  const labelOf = (a: AccountView) => lens === "all" ? "全部账号" : lens === "platform" ? a.platformName
    : lens === "persona" ? (a.personaName || "未设置人设")
    : lens === "region" ? (a.region === "cn" ? "国内" : "海外")
    : (a.topic || "未设置比较主题");
  const keyOf = (a: AccountView) => lens === "all" ? "every" : lens === "platform" ? a.platform
    : lens === "persona" ? a.personaId
    : lens === "region" ? a.region
    : (a.topic || "__empty__");
  const groups = [...accounts.reduce((map, a) => {
    const key = keyOf(a);
    const item = map.get(key) ?? { label: labelOf(a), accounts: [] as AccountView[] };
    item.accounts.push(a); map.set(key, item); return map;
  }, new Map<string, { label: string; accounts: AccountView[] }>())];
  const shown = groups.some(([key])=>key===selected) ? groups.filter(([key])=>key===selected) : groups;
  const switchLens = (next: CompareLens) => { setLens(next); setSelected("all"); };
  const total = (xs: readonly AccountView[]) => xs.reduce((sum, a) => sum + (a.followers ?? 0), 0);
  const delta = (xs: readonly AccountView[]) => xs.some(a => a.delta != null) ? xs.reduce((sum, a) => sum + (a.delta ?? 0), 0) : null;
  const latest = new Map<string,PostRow>();
  for(const row of posts) if((latest.get(row.accountId)?.readAt ?? -Infinity)<row.readAt) latest.set(row.accountId,row);
  const latestPost = (accountId:string)=>latest.get(accountId);
  const engagement = (post?: PostRow) => post && post.likes != null && post.saves != null && post.comments != null ? post.likes + post.saves + post.comments : null;
  return <section className="ops-strategies">
    <div className="ops-compare-guide"><div><b>比较维度</b><small>{lensMeta[lens].help}</small></div><div className="ops-lens-tabs">{(Object.keys(lensMeta) as CompareLens[]).map(k => <button key={k} className={lens === k ? "on" : ""} onClick={() => switchLens(k)}>{lensMeta[k].label}</button>)}</div></div>
    {lens!=="all" && <div className="ops-group-filter"><button className={selected === "all" ? "on" : ""} onClick={() => setSelected("all")}>全部 {accounts.length}</button>{groups.map(([key, group]) => <button key={key} className={selected === key ? "on" : ""} onClick={() => setSelected(key)}>{group.label} <b>{group.accounts.length}</b></button>)}</div>
    }
    {shown.map(([key, group]) => {
      const groupDelta = delta(group.accounts);
      return <section className="ops-persona ops-compare-group" key={key}>
        <div className="ops-persona-head"><span className="ops-avatar large">{group.label.slice(0, 1)}</span><div><b>{group.label}</b><small>{group.accounts.length} 个账号 · 粉丝 {fans(total(group.accounts))} · 约 24h {signed(groupDelta)}</small></div><span className="sp" /><span className="ops-group-purpose">互动为最新采集作品的赞、评、藏合计</span></div>
        <div className="ops-compare-table"><div className="ops-compare-head"><span>账号</span><span>平台 / 区域</span><span>手机</span><span>粉丝</span><span>约 24h</span><span>最新内容</span><span>目标 / 主题</span><span>状态</span></div>{[...group.accounts].sort((a,b)=>(b.delta??-Infinity)-(a.delta??-Infinity)).map(a => { const post = latestPost(a.id); const score = engagement(post); return <div className="ops-compare-row" key={a.id} tabIndex={-1} id={"compare-"+a.id} data-row={a.id}><button className="plain ops-account-name account-link" onClick={() => ctx.navigation.account(a.id)}><b>{a.handle}</b><small>{a.personaName}</small></button><span>{a.platformName} · {a.region === "cn" ? "国内" : "海外"}</span><button className="plain" onClick={() => ctx.navigation.previewPhone(a.phoneId)}>{ctx.devices.find(p => p.id === a.phoneId)?.name ?? "未关联"}</button><strong>{fans(a.followers)}</strong><span className={(a.delta ?? 0) < 0 ? "down" : "up"}>{signed(a.delta)}</span><span className="ops-compare-post">{score == null ? "暂无完整数据" : `互动 ${score.toLocaleString()}`}{post?.vsUsual != null && <small>平时 ×{post.vsUsual.toFixed(1)}</small>}</span><span className="ops-compare-goal">{a.goal || "未设置目标"}{lens === "topic" && a.topic ? <small>主题 · {a.topic}</small> : null}</span><span className={`ops-state ${a.status === "bad" || (a.delta ?? 0) < 0 ? "warn" : a.status === "hot" ? "good" : ""}`}>{a.status === "bad" ? "需要处理" : a.status === "hot" ? "增长中" : "稳定"}</span></div>; })}</div>
        <div className="ops-compare-actions"><span>想调整这组账号的方向？</span><button className="btn sm" onClick={() => { if (group.accounts.length) ctx.insights.discuss(group.accounts.map(a=>a.id), `讨论${group.label}的运营方向`, group.accounts.map(a => `${a.handle} · ${a.platformName} · ${a.region === "cn" ? "国内" : "海外"} · 粉丝 ${fans(a.followers)} · 约24h ${signed(a.delta)} · 主题 ${a.topic || "未设置"}`).join("\n")); }}>带这组数据讨论</button></div>
      </section>;
    })}
    {!groups.length && <div className="ops-empty-callout"><b>还没有账号</b><small>先在手机页绑定账号，再回来选择比较维度。</small></div>}
  </section>;
}

function Plan({ ctx, accounts, tick }: { ctx: Ops; accounts: readonly AccountView[]; tick: number }) {
  return <section className="ops-plan"><div className="ops-section-intro"><div><h2>账号执行计划</h2><p>这里查看发布、读数据、回复和养号在账号上的执行节奏。具体执行结果仍可在账号和任务页追踪。</p></div><button className="btn pri" onClick={() => ctx.tasks.create(undefined, "pub")}><Icon name="upload" size={15}/> 安排发布</button></div><Calendar ctx={ctx} accounts={accounts} tick={tick} /></section>;
}

function WorkflowView({ ctx, skills }: { ctx: Ops; skills: SkillCard[] }) {
  return <section className="ops-workflows"><div className="ops-section-intro"><div><h2>日常托管流程</h2><p>流程是执行能力，账号策略决定什么时候使用它们。</p></div></div><div className="tpl">{skills.map(s => { const k = s.id.split(".").pop() ?? ""; const rate = s.runs30d ? Math.round(s.ok30d / s.runs30d * 100) : null; return <article className="tpc" key={s.id}><div className="h"><span className="ic3"><Icon name={ICON[k] ?? "spark"} size={16}/></span><b>{s.title}</b><span className="dim mono" style={{ marginLeft: "auto", fontSize: 11 }}>v{s.version}</span></div><p>{s.about}</p><div className="rr">{rate != null ? `近 30 天 ${s.runs30d} 次 · 成功率 ${rate}%` : "还没跑过"}</div><div className="dim" style={{ fontSize: 11.5 }}>{schedText(s.schedule)}</div><div className="f"><span className={`st ${s.accounts.length ? "ok" : "fx"}`}>{s.accounts.length ? `${s.accounts.length} 个号在用` : "已有流程"}</span><button className="btn sm" onClick={() => ctx.tasks.create(s.id, k === "publish" ? "pub" : "rep")}>交给 Loop</button></div></article>})}{skills.length === 0 && <div className="dim">这个空间还没有流程</div>}</div></section>;
}

/** 实时提醒：展示增长异常账号和待确认评论。 */
function Live({ ctx, live, accounts, reload }: { ctx: Ops; live: LiveView[]; accounts: readonly AccountView[]; reload: () => void }) {
  if (live.length === 0) {
    return <div><div className="lvh calm"><span className="pd ok" /><b>暂未发现互动增长异常</b><span className="dim">· 提交后 2 小时内，根据已授权的采集结果判断互动速度。未采集时无法判断。</span></div><div className="card" style={{ padding: "14px 18px", marginTop: 12 }}><h4 className="h4">各个号此刻</h4><div className="log">{accounts.map(a => { const p = ctx.devices.find(x => x.id === a.phoneId); return <div key={a.id} className="r" style={{ gridTemplateColumns: "1.2fr 1fr 1fr auto", cursor: "pointer" }} onClick={() => ctx.navigation.account(a.id)}><span>{a.handle}</span><span className="dim">{p?.running ? `正在${p.running}` : p?.next ? `接下来：${p.next}` : "待命"}</span><span className="dim">{a.statusNote || STATUS[a.status]}</span><span className="peek" onClick={e => { e.stopPropagation(); ctx.navigation.previewPhone(a.phoneId); }}>看一眼</span></div>; })}</div></div></div>;
  }
  return <div style={{ display: "grid", gap: 18 }}>{live.map(l => <LiveOne key={l.accountId} ctx={ctx} l={l} reload={reload} />)}</div>;
}

function LiveOne({ ctx, l, reload }: { ctx: Ops; l: LiveView; reload: () => void }) {
  const [edit, setEdit] = useState<Record<string, string>>({});
  const last = l.series[l.series.length - 1]?.[1];
  const hours = l.publishedAt ? Math.max(0.25, (Date.now() - l.publishedAt) / 3_600_000) : null;
  const pace = last != null && hours && l.median ? (last / hours) / Math.max(l.median / 24, 1 / 24) : null;
  const W = 300, H = 90;
  const xs = l.series.map(p => p[0]), ys = l.series.map(p => p[1]);
  const x0 = Math.min(...xs, l.publishedAt ?? Infinity), x1 = Math.max(...xs, x0 + 1);
  const ymax = Math.max(...ys, l.median ?? 0, 1);
  const X = (t:number) => 10 + ((t - x0) / (x1 - x0)) * (W - 20), Y = (v:number) => H - 10 - (v / ymax) * (H - 20);
  const pending = l.comments.filter(c => c.status === "pending").length;
  const priority = (text:string) => /报价|价格|多少钱|购买|链接|怎么买|合作|广告|投诉|退款|售后/.test(text);
  const rank = (c:LiveView["comments"][number]) => c.status !== "pending" ? 2 : priority(c.text) ? 0 : 1;
  const ordered = [...l.comments].sort((a,b) => rank(a) - rank(b) || b.at - a.at);
  const send = async (c:{draftId:string}, text?:string) => { try { await ctx.comments.send(c.draftId, text); ctx.toast(text ? "已按修改稿排队，等待发送" : "已排队，等待发送"); reload(); ctx.refresh(); } catch(e) { ctx.toast(String(e), true); } };
  return <div><div className="lvh"><span className="pd or" /><b>互动增长</b> · {l.title ? `「${l.title}」` : ""} · {l.handle}{l.publishedAt ? ` · 发布 ${ago(l.publishedAt)}` : ""}<span style={{ flex: 1 }} /><span className="dim">互动速度较高，回复按账号授权进行</span></div><div className="lvg"><div className="card lvm"><h4>互动速度对比</h4><div className="vel"><div><b>{pace ? `×${pace.toFixed(1)}` : "—"}</b><span>互动速度<br />对比平时</span></div>{l.series.length > 1 ? <svg width={W} height={H}>{l.median != null && <line x1={10} x2={W - 10} y1={Y(l.median)} y2={Y(l.median)} stroke="var(--fg3)" strokeDasharray="3 3" />}<path d={l.series.map((p,i) => `${i ? "L" : "M"}${X(p[0])} ${Y(p[1])}`).join("")} fill="none" stroke="var(--orange)" strokeWidth="2" /></svg> : <span className="dim" style={{ fontSize: 12 }}>读到第二次数据后画出走势</span>}</div><div className="kv"><span>赞评藏</span><b>{last ?? "—"}</b></div><div className="kv"><span>等你确认的评论</span><b style={{ color: pending ? "var(--orange)" : undefined }}>{pending} 条</b></div><div className="row2" style={{ marginTop: 10 }}><button className="btn sm" onClick={() => ctx.navigation.previewPhone(l.phoneId)}>看手机</button><button className="btn sm gh" onClick={() => ctx.navigation.account(l.accountId)}>账号详情</button></div></div><div className="card lvc"><h4>评论区 · 最新记录<span>{pending} 条待确认</span></h4>{ordered.map(c => <div key={c.draftId} className="lcm"><div className="q"><b>{c.user || "粉丝"}</b>{c.text}<span className="dim mono" style={{ marginLeft: "auto", fontSize: 10.5 }}>{hhmm(c.at)}</span></div>{c.status === "pending" ? <div className="hold">{edit[c.draftId] === undefined ? <div className="dr"><small>Loop 的草稿 · 等你确认</small>{c.reply}</div> : <div className="dr"><small>你的改法</small><input className="tin" style={{ padding: "6px 10px", fontSize: 13 }} value={edit[c.draftId]} onChange={e => setEdit({ ...edit, [c.draftId]: e.target.value })} /></div>}<div className="acts">{edit[c.draftId] === undefined ? <><button className="btn sm pri" onClick={() => send(c)}>通过</button><button className="btn sm" onClick={() => setEdit({ ...edit, [c.draftId]: c.reply })}>改一下</button><button className="btn sm gh" onClick={async () => { try { await ctx.comments.drop(c.draftId); reload(); ctx.refresh(); } catch(e) { ctx.toast(String(e), true); } }}>不回</button></> : <button className="btn sm pri" onClick={() => send(c, edit[c.draftId])}>发送并教它</button>}</div></div> : <div className="rp2"><small>Loop · {c.status === "dropped" ? "没有回" : c.status === "edited" ? "已确认修改稿" : "已确认回复"}</small>{c.status === "dropped" ? "—" : c.reply}</div>}</div>)}</div></div></div>;
}

const KIND_C: Record<string, string> = { publish: "var(--orange)", reply_comments: "var(--blue)", read_stats: "var(--mint)", warmup: "var(--amber)", morning_check: "var(--violet)" };

/** 日历 (prototype `#o-cal`): each account's week — posts, and what Loop runs on its phone. */
function Calendar({ ctx, accounts, tick }: { ctx: Ops; accounts: readonly AccountView[]; tick: number }) {
  const [off, setOff] = useViewState("ops.week",0);
  const [items, setItems] = useState<CalItem[]>([]);
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const from = day0.getTime() + off * 7 * 86_400_000 - ((day0.getDay() + 6) % 7) * 86_400_000;
  useEffect(() => { ctx.calendar(from).then(setItems).catch((e) => ctx.toast(String(e), true)); }, [from, tick]);
  const days = Array.from({ length: 7 }, (_, i) => new Date(from + i * 86_400_000));
  const WD = ["日", "一", "二", "三", "四", "五", "六"];
  return (
    <div className="calg">
      <div className="calnote">
        <span>同一部手机上的发布会自动错开 ≥ 20 分钟，夜间休息不跑</span>
        {Object.entries({ publish: "发布", reply_comments: "回评论", read_stats: "读数据", warmup: "养号", morning_check: "晨检" }).map(([k, l]) => <span key={k}><i style={{ background: KIND_C[k] }} />{l}</span>)}
        <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
          <button className="btn sm gh" onClick={() => setOff(off - 1)}>‹ 上周</button>
          <button className="btn sm gh" onClick={() => setOff(0)}>本周</button>
          <button className="btn sm gh" onClick={() => setOff(off + 1)}>下周 ›</button>
        </span>
      </div>
      <div className="c0 hd" style={{ color: "var(--fg3)" }}>账号</div>
      {days.map((d) => <div key={d.getTime()} className={`hd ${d.getTime() === day0.getTime() ? "today" : ""}`}>周{WD[d.getDay()]}<b>{d.getDate()}</b></div>)}
      {accounts.map((a) => (
        <Row key={a.id} a={a} ctx={ctx} days={days} items={items.filter((x) => x.accountId === a.id)} />
      ))}
      {accounts.length === 0 && <div className="c0" style={{ gridColumn: "1 / -1" }}>还没有账号</div>}
    </div>
  );
}

function Row({ a, ctx, days, items }: { a: AccountView; ctx: Ops; days: Date[]; items: CalItem[] }) {
  const p = ctx.devices.find((x) => x.id === a.phoneId);
  return (
    <>
      <div className="c0" style={{ cursor: "pointer" }} onClick={() => ctx.navigation.account(a.id)}>
        <span className="ava" style={{ width: 26, height: 26, fontSize: 11, borderRadius: "50%", background: "linear-gradient(135deg,#d9cbb0,#8c7b62)", color: "#1a160f", display: "grid", placeItems: "center" }}>{a.avatar?<img width="26" height="26" style={{borderRadius:"50%"}} src={a.avatar} alt=""/>:a.handle.replace(/^@/,"").slice(0,1)||"号"}</span>
        <span style={{ minWidth: 0 }}><span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.handle}</span><span className="dim" style={{ fontSize: 11 }}>手机 {p?.name ?? ""}</span></span>
      </div>
      {days.map((d) => {
        const end = d.getTime() + 86_400_000;
        const list = items.filter((x) => x.at >= d.getTime() && x.at < end);
        const groups=list.map(first=>({first,k:first.kind,n:1}));
        return (
          <div key={d.getTime()}>
            {groups.map((g, i) => (
              <button key={i} onClick={()=>ctx.navigation.calendarItem(g.first)} className={`cp2 ${g.first.status === "failed" ? "failed" : g.first.status === "done" || g.first.status === "published" ? "done" : ""}`} style={{ ["--c" as any]: KIND_C[g.k] ?? "var(--blue)" }}
                title={`${g.first.title} · ${g.first.status}`}>
                <small>{hhmm(g.first.at)}{g.n > 1 ? ` ×${g.n}` : ""}{g.first.status === "planned" ? " · 计划" : g.first.status === "scheduled" ? " · 已排期" : g.first.status === "draft" ? " · 待确认" : ""}</small>
                {g.first.kind === "publish" ? g.first.title || "发布" : g.first.title}
              </button>
            ))}
          </div>
        );
      })}
    </>
  );
}
