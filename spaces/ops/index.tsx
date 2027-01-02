import { useViewState } from "../sdk";
import { useEffect, useState } from "react";
import type { SpaceProps, SpaceAccount as AccountView, CalItem, LiveView, PostRow, SkillCard, MonitorPlan } from "../sdk";
import { fans, hhmm, schedText, signed, STATUS, ago, dateTimeLabel } from "./format";
import { Audience, Spark, tone, total } from "./Trends";
import { ContentComparison } from "./ContentComparison";
import "./style.css";

type IconName = "upload" | "chat" | "database" | "spark" | "clock" | "arrowRight" | "alert";
const TASK: Record<string, string> = { publish: "发布", reply_comments: "回评论", read_stats: "读数据", warmup: "养号", morning_check: "晨检" };
const ICON: Record<string, IconName> = { publish: "upload", reply_comments: "chat", read_stats: "database", warmup: "spark", morning_check: "clock" };
function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const content = name === "upload" ? <><path d="M10 13V3.5M6.5 7l3.5-3.5L13.5 7M4 12.5v3h12v-3" /></>
    : name === "alert" ? <><circle cx="10" cy="10" r="7.5"/><path d="M10 6v5m0 3v.1"/></>
    : name === "chat" ? <><path d="M3 5.5A2.5 2.5 0 0 1 5.5 3h9A2.5 2.5 0 0 1 17 5.5v5A2.5 2.5 0 0 1 14.5 13H9l-4.5 4v-4.2A2.5 2.5 0 0 1 3 10.5z" /><path d="M6.5 7.5h7M6.5 10h4" /></>
    : name === "database" ? <><ellipse cx="10" cy="5" rx="6" ry="2.5" /><path d="M4 5v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5M4 10v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-5" /></>
    : name === "clock" ? <><circle cx="10" cy="10" r="7" /><path d="M10 6v4l2.5 1.5" /></>
    : name === "arrowRight" ? <><path d="M3.5 10h12" /><path d="m11 5.5 4.5 4.5-4.5 4.5" /></>
    : <path d="m10 2 1.5 6.5L18 10l-6.5 1.5L10 18l-1.5-6.5L2 10l6.5-1.5z" />;
  return <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{content}</svg>;
}

type Ops = Pick<SpaceProps, "addAccount"> & Required<Pick<SpaceProps, "accounts" | "devices" | "analytics" | "skills" | "comments" | "tasks" | "insights" | "monitor" | "navigation" | "calendar" | "refresh" | "toast">>;

export default function Operations(props: SpaceProps) {
  const { accounts, devices, analytics, skills, comments, tasks, insights, monitor, navigation, calendar, refresh, toast } = props;
  if (!accounts || !devices || !analytics || !skills || !comments || !tasks || !insights || !monitor || !navigation || !calendar) {
    return <p>运营空间缺少所需能力，请检查空间清单或更新宿主。</p>;
  }
  const ctx: Ops = { addAccount: props.addAccount, accounts, devices, analytics, skills, comments, tasks, insights, monitor, navigation, calendar, refresh, toast };
  return <Overview extra={props.browserAccounts} ctx={ctx} name={props.manifest.name} tab={props.tab} tick={props.revision} />;
}

function Overview({ ctx, name, tab, tick, extra = [] }: { extra?: SpaceProps["browserAccounts"]; ctx: Ops; name: string; tab?: string; tick: number }) {
  const { accounts } = ctx;
  const legacy: Record<string, string> = { acct: "accounts", ct: "overview", strategy: "overview", review: "overview", cal: "plan", tpl: "automation", live: "attention" };
  const original = tab?.startsWith("content:") ? tab.slice(8) : undefined;
  const requested = original ? "content" : legacy[tab ?? ""] ?? tab ?? "overview";
  const valid = ["overview","accounts","content","monitor","plan","automation","attention"].includes(requested)
    || (requested === "work" && !!ctx.insights.work);
  const [t, nav] = useViewState("ops.tab", valid ? requested : "overview");
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [allLive, setLive] = useState<LiveView[]>([]);
  useEffect(() => {
    let current = true;
    const fail = (e: unknown) => { if (current) ctx.toast(String(e), true); };
    ctx.analytics.live().then(rows => { if (current) setLive(rows); }).catch(fail);
    ctx.skills.list().then(rows => { if (current) setSkills(rows); }).catch(fail);
    return () => { current = false; };
  }, [tick]);
  const live = allLive.filter(l => accounts.some(a => a.id === l.accountId));
  const browser = [...accounts, ...extra].filter(a=>a.browser)
    .sort((a,b)=>(b.browser?.samples[0]?.at??0)-(a.browser?.samples[0]?.at??0));
  const parent = t === "content" ? "accounts" : t === "accounts" || t === "plan" ? t : "overview";
  return (
    <div className="space-layout ops-space ops-redesign">
      <header className="space-header">
        <div className="space-heading"><h1>{name}</h1></div>
        <nav className="space-nav ops-nav" aria-label="运营空间导航">
          {[["overview", "总览"], ["accounts", "全部账号 · 横向对比"], ["plan", "运营日历"]].map(([key, label]) => (
            <button key={key} aria-current={parent === key ? "page" : undefined} onClick={() => nav(key)}>{label}</button>
          ))}
        </nav>
        <button className="btn pri" onClick={() => ctx.tasks.create(undefined, "pub")}><Icon name="upload" size={17}/> 发布内容</button>
      </header>
      <main className="ops-body" key={t}>
        {t !== parent && parent === "overview" && <div className="ops-back">
          <button className="ops-link" onClick={() => nav("overview")}><Icon name="arrowRight" size={15}/> 返回总览</button>
          {t === "monitor" && <h2>数据监测</h2>}
          {t === "attention" && <h2>互动动态</h2>}
          {t === "work" && <h2>今天的运营工作</h2>}
        </div>}
        {t === "work" && ctx.insights.work}
        {(t==="monitor"||t==="accounts"&&!accounts.length)&&browser.length>0&&
          <BrowserOverview accounts={browser} open={ctx.navigation.account}/>}
        {t==="overview"&&<Dashboard ctx={ctx} skills={skills} live={live} tick={tick} onOpen={nav} browser={browser}/>}
        {t === "monitor" && <Monitoring ctx={ctx} accounts={accounts} skills={skills} />}
        {parent === "accounts" && <Comparison original={original} ctx={ctx} tick={tick} extra={extra} content={t === "content"} nav={nav}/>}
        {t==="accounts" && accounts.length>0 && browser.length>0 && <BrowserOverview accounts={browser} open={ctx.navigation.account}/>}
        {t === "plan" && <Calendar ctx={ctx} accounts={accounts} tick={tick} />}
        {t === "automation" && <>{ctx.tasks.routines}<details className="ops-more"><summary>单项流程与成功率</summary><WorkflowView ctx={ctx} skills={skills} /></details></>}
        {t === "attention" && <Live ctx={ctx} live={live} accounts={accounts} reload={() => ctx.analytics.live().then(setLive).catch(e => ctx.toast(String(e), true))} />}
      </main>
    </div>
  );
}

function BrowserOverview({accounts,open}:{accounts:AccountView[];open:(id:string)=>void}) {
  const [all,setAll]=useState(false);
  return <section className="ops-web" aria-label="浏览器采集">
    <header><h3>浏览器采集 · {accounts.length} 个账号</h3><small>独立展示，不计入手机合计</small>
      {accounts.length>3&&<button className="ops-link" onClick={()=>setAll(!all)}>{all?"收起":"查看全部"}</button>}
    </header>
    <div>{(all?accounts:accounts.slice(0,3)).map(a=>{
      const web=a.browser!;
      const sample=web.samples[0];
      return <button key={web.id} onClick={()=>open(a.id)} title={"查看 "+a.handle+" 的账号详情和历史记录"}>
        <strong>{a.platformIcon&&<img src={a.platformIcon} width={20} height={20} alt=""/>}{a.platformName} · {a.handle}</strong>
        <small>{web.standalone?"仅浏览器":"已关联手机"} · {web.identity}</small>
        {sample?<><div>{Object.entries(sample.metrics).map(([k,v])=><span key={k}>{k} <b>{v}</b></span>)}</div>
          <small>{sample.scope} · {sample.automatic?"自动采集":"手动核对"} {dateTimeLabel(sample.at)}</small></>
          :<div>暂无浏览器数据，前往账号详情采集 <Icon name="arrowRight"/></div>}
      </button>;
    })}</div>
  </section>;
}

function Identity({ a }: { a: AccountView }) {
  return <span className="ops-identity">
    <span className="ops-avatar">
      {a.avatar ? <img src={a.avatar} alt=""/> : a.handle.replace(/^@/, "").slice(0, 1) || "号"}
      {a.platformIcon && <img className="ops-platform" src={a.platformIcon} alt=""/>}
    </span>
    <span><b>{a.handle}</b><small>{a.platformName}{a.personaName && " · " + a.personaName}</small></span>
  </span>;
}

function Status({ a }: { a: AccountView }) {
  if (a.status==="new") return <span/>;
  const warn = ["bad", "need"].includes(a.status);
  return <span className={"ops-state " + (warn ? "warn" : a.status === "hot" ? "good" : "")}
    title={a.statusNote}>{STATUS[a.status] ?? "—"}</span>;
}

function Dashboard({ ctx, skills, live, tick, onOpen, browser }: {
  browser: AccountView[];
  ctx: Ops; skills: SkillCard[]; live: LiveView[]; tick: number; onOpen: (tab: string) => void;
}) {
  const { accounts } = ctx;
  const [items, setItems] = useState<CalItem[] | null>();
  const from = new Date().setHours(0, 0, 0, 0);
  useEffect(() => {
    if (!accounts.length) return;
    let current = true;
    ctx.calendar(from).then(rows => { if (current) setItems(rows); })
      .catch(e => { if (current) { setItems(null); ctx.toast(String(e), true); } });
    return () => { current = false; };
  }, [from, tick, accounts.length]);
  const web = browser.length ? <BrowserOverview accounts={browser} open={ctx.navigation.account}/> : null;
  if (!accounts.length) return web ?? <div className="ops-empty">
    <Icon name="spark" size={26}/>还没有手机账号
    {ctx.addAccount && <button className="btn sm" onClick={ctx.addAccount}>添加账号</button>}
  </div>;

  const now = Date.now();
  const planned = items?.filter(x => x.at >= now && x.at < from + 7 * 86400000
    && !["done","published","failed","cancelled","canceled"].includes(x.status)
    && accounts.some(a => a.id === x.accountId)).sort((a,b) => a.at - b.at).slice(0, 4);
  const featured = live[0];
  const pending = live.reduce((sum, l) => sum + l.comments.filter(c => c.status === "pending").length, 0);
  const risk = accounts.filter(a => a.status === "bad" || a.status === "need" || (a.delta ?? 0) < 0);
  const monitored = accounts.filter(a => ctx.monitor.plans.some(p => p.accountId === a.id && p.enabled && p.collect && p.goal === a.goal));
  const runs = skills.reduce((sum, s) => sum + s.runs30d, 0);
  const ok = skills.reduce((sum, s) => sum + s.ok30d, 0);
  const sorted = [...accounts].sort((a, b) => (b.delta ?? -Infinity) - (a.delta ?? -Infinity));
  const leader=sorted[0];
  const positive=sorted.reduce((n,a)=>n+Math.max(0,a.delta??0),0);
  const measured=sorted.filter(a=>a.delta!=null).length;
  const growth=leader && (leader.delta??0)>0
    ? leader.handle+" 近 24 小时新增 "+signed(leader.delta)+"，占增长账号新增合计的 "+(100*leader.delta!/positive).toFixed(1)+"%。"
    : "";
  return <div className="ops-dashboard">
    <section className="ops-panel ops-performance">
      <Audience accounts={accounts} compare={ctx.analytics.distributions ? () => onOpen("content") : undefined}/>
      {growth && measured>1 && <div className="ops-observation">
        <span>{growth} <small>{measured}/{accounts.length} 个账号可比较</small></span>
        <button className="ops-link" onClick={()=>ctx.insights.discuss([leader.id],"分析 "+leader.handle+" 的增长",
          growth+"比较基于手机端有记录的账号。"+(leader.statusNote??"")+" 请从已采集作品中找线索，区分已知事实与猜测，并建议下一篇选题。")}>分析增长与选题 →</button>
      </div>}
      <div className="ops-roster">
        <div className="ops-line ops-labels"><span>账号 · {accounts.length}</span><span>粉丝</span><span>近 24 小时</span><span>近 7 天</span><span>状态</span></div>
        {sorted.slice(0, 6).map(a => <button key={a.id} className="ops-line" onClick={() => ctx.navigation.account(a.id)}>
          <Identity a={a}/>
          <b title={a.followers?.toLocaleString()}>{fans(a.followers)}</b>
          <span className={tone(a.delta)}>{signed(a.delta)}</span>
          <span><Spark data={a.trend}/></span>
          <Status a={a}/>
        </button>)}
      </div>
      {accounts.length > 6 && <button className="ops-link" onClick={() => onOpen("accounts")}>全部 {accounts.length} 个账号 <Icon name="arrowRight"/></button>}
    </section>
    <aside className="ops-side">
      <section className="ops-panel">
        <div className="ops-panel-head"><h3>需要关注</h3><button className="ops-link" onClick={() => onOpen("attention")}>互动动态 <Icon name="arrowRight"/></button></div>
        {!!live.length && <button className="ops-event" onClick={() => onOpen("attention")}>
          <span className="ops-icon"><Icon name="chat" size={18}/></span>
          <span><b>{pending ? pending + " 条评论待确认" : live.length + " 个账号互动上升"}</b>
            <small>{live.length > 1 ? live.length + " 个账号互动上升" : featured.handle + " · " + (featured.title || "互动上升")}</small></span><Icon name="arrowRight"/>
        </button>}
        {risk.map(a => <button key={a.id} className="ops-event" onClick={() => ctx.navigation.account(a.id)}>
          <span className="ops-icon warn"><Icon name="alert" size={18}/></span>
          <span><b>{a.handle}</b><small>{a.status === "bad" || a.status === "need" ? a.statusNote || STATUS[a.status] : "近 24 小时粉丝 " + signed(a.delta)}</small></span>
          <Icon name="arrowRight"/>
        </button>)}
        {!risk.length && !live.length && <div className="ops-muted">暂无提醒</div>}
      </section>
      <section className="ops-panel">
        <div className="ops-panel-head"><h3>接下来 7 天</h3><button className="ops-link" onClick={() => onOpen("plan")}>日历 <Icon name="arrowRight"/></button></div>
        {planned?.length ? planned.map((item, i) => <button className="ops-event agenda" key={i} onClick={() => ctx.navigation.calendarItem(item)}>
          <span className="ops-icon" style={{color: KIND_C[item.kind]}}><Icon name={ICON[item.kind] ?? "clock"} size={18}/></span>
          <span><b>{item.title || TASK[item.kind] || "任务"}</b><small>{accounts.find(a => a.id === item.accountId)?.handle}</small></span>
          <time>{dateTimeLabel(item.at)}</time>
        </button>) : <div className="ops-muted">{items === null ? "安排读取失败" : items ? "暂无安排" : "正在读取安排…"}</div>}
      </section>
      <div className="ops-panel ops-tools">
        <button onClick={() => onOpen("monitor")}><Icon name="database" size={19}/><span><span>数据监测</span><small>{monitored.length} / {accounts.length} 自动采集</small></span><Icon name="arrowRight"/></button>
        <button onClick={() => onOpen("automation")}>
          {runs ? <svg width="23" height="23" viewBox="0 0 24 24" fill="none" strokeWidth="3" aria-hidden="true">
            <circle cx="12" cy="12" r="10" stroke="var(--line)"/>
            <circle cx="12" cy="12" r="10" pathLength="100" transform="rotate(-90 12 12)" stroke={ok/runs < .8 ? "var(--amber)" : "var(--mint)"} strokeDasharray={100*ok/runs+" 100"}/>
          </svg> : <Icon name="clock" size={19}/>}
          <span><span>运营方案</span><small title={ok + " / " + runs + " 次成功"}>{runs ? "30 天成功率 " + Math.round(100*ok/runs) + "%" : "近 30 天未运行"}</small></span><Icon name="arrowRight"/>
        </button>
      </div>
      {web}
    </aside>
  </div>;
}

const focusLabels: Record<string, string> = { followers: "粉丝增长", engagement: "互动表现", comments: "评论反馈", saves: "收藏意愿" };
const interval = (hours: number) => hours === 24 ? "每天" : hours === 168 ? "每周" : "每 " + hours + " 小时";

function Monitoring({ ctx, accounts, skills }: { ctx: Ops; accounts: readonly AccountView[]; skills: SkillCard[] }) {
  const [editing, setEditing] = useState<string>();
  const [busy, setBusy] = useState(false);
  return <section className="ops-monitoring ops-panel">
    {accounts.map(a => {
      const plan = ctx.monitor.plans.find(p => p.accountId === a.id);
      const canCollect = skills.some(s => s.id === a.platform + ".read_stats");
      const review = ctx.monitor.reviews.filter(r => r.accountId === a.id).sort((x,y) => y.at - x.at)[0];
      const freshAt = Math.max(a.followersAt ?? 0, review?.readAt ?? 0);
      const changed = !!plan && plan.goal !== a.goal;
      const active = plan?.enabled && !changed;
      const state = !canCollect ? "暂不支持" : changed ? "待确认" : !active ? plan ? "已暂停" : "未开启"
        : interval(plan.hours) + (plan.collect ? "采集" : "复盘已有数据");
      const phone = ctx.devices.find(d => d.id === a.phoneId)?.name;
      return <article className="ops-monitor-card" key={a.id} id={"monitor-"+a.id} tabIndex={-1}>
        <div className="ops-monitor-row">
          <button className="ops-link" onClick={() => ctx.navigation.account(a.id)}><Identity a={a}/></button>
          <button className="ops-link" disabled={!phone} onClick={() => ctx.navigation.previewPhone(a.phoneId)}>{phone || "未关联手机"}</button>
          <span>{freshAt ? ago(freshAt) : "暂无数据"}</span>
          <span className={active && canCollect ? "up" : "dim"}>{state}</span>
          {canCollect && <button className="btn sm" disabled={busy} aria-expanded={editing === a.id}
            onClick={() => setEditing(editing === a.id ? undefined : a.id)}>
            {editing === a.id ? "收起" : active ? "调整监测" : "开启数据监测"}
          </button>}
        </div>
        {plan?.reason && plan.enabled && !changed && <div className="ops-warn">{plan.reason}</div>}
        {review && <details className="ops-result"><summary>最近复盘 · {ago(review.at)}</summary>
          {review.strategy} {review.runId && ctx.monitor.trace && <button className="plain" onClick={() => ctx.monitor.trace?.(review.runId!)}>采集记录</button>}
        </details>}
        {editing === a.id && canCollect && <MonitorEditor key={JSON.stringify([a.goal, a.phoneId, plan?.revision])}
          ctx={ctx} a={a} plan={plan} busy={busy} setBusy={setBusy} close={() => setEditing(undefined)}/>}
      </article>;
    })}
    {!accounts.length && <div className="ops-muted">暂无账号</div>}
  </section>;
}

function MonitorEditor({ ctx, a, plan, busy, setBusy, close }: {
  ctx: Ops; a: AccountView; plan?: MonitorPlan; busy: boolean; setBusy: (v: boolean) => void; close: () => void;
}) {
  const changed = !!plan && plan.goal !== a.goal;
  const [focus, setFocus] = useState(plan?.focus || "followers");
  const [hours, setHours] = useState(plan?.hours || 24);
  const [collect, setCollect] = useState(changed ? false : plan?.collect ?? true);
  const save = async () => {
    if (!a.goal || busy) return;
    setBusy(true);
    try {
      await ctx.monitor.configure({ accountId: a.id, revision: plan?.revision ?? 0, goal: a.goal,
        enabled: true, focus, hours, collect, target: plan?.target ?? null });
      ctx.toast(a.handle + (collect ? " 已开启自动采集" : " 仅复盘已有数据"));
      close();
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };
  return <div className="ops-monitor-editor">
    {!a.goal ? <button className="btn sm" onClick={() => ctx.navigation.account(a.id, "ov")}>去账号概况设置目标</button> : <>
      {changed && <span className="ops-warn">目标已改为「{a.goal}」，请重新确认采集授权。</span>}
      <details>
        <summary>{interval(hours)} · {focusLabels[focus]}　调整</summary>
        <div className="ops-options">
          <label>观察指标<select disabled={busy} value={focus} onChange={e => setFocus(e.target.value)}>
            {Object.entries(focusLabels).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
          </select></label>
          <label>频率<select disabled={busy} value={hours} onChange={e => setHours(Number(e.target.value))}>
            {[12,24,48,72,168].map(h => <option key={h} value={h}>{interval(h)}</option>)}
          </select></label>
        </div>
      </details>
      <label><input type="checkbox" disabled={busy} checked={collect} onChange={e => setCollect(e.target.checked)}/>允许每轮用绑定手机读取数据，可能产生模型费用</label>
      <button className="btn sm pri" disabled={busy} onClick={save}>{busy ? "保存中…" : collect ? "确认并开启采集" : "仅复盘已有数据"}</button>
    </>}
    <button className="btn sm gh" disabled={busy} onClick={close}>取消</button>
  </div>;
}

type CompareLens = "all" | "platform" | "persona" | "region" | "topic";

function Comparison({ ctx, tick, extra, content, nav, original }: {
  original?: string;
  ctx: Ops; tick: number; extra: readonly AccountView[]; content: boolean; nav: (tab: string) => void;
}) {
  const [lens, setLens] = useViewState<CompareLens>("ops.lens","all");
  const [selected, setSelected] = useViewState("ops.group","all");
  const lenses = { all: "全部账号", content: "按内容", platform: "按平台", persona: "按人设", region: "按区域", topic: "按主题" };
  const switchLens = (next: keyof typeof lenses) => {
    if (next === "content") return nav("content");
    setLens(next);
    setSelected("all");
    nav("accounts");
  };
  return <section className="ops-strategies">
    <div className="ops-lens-tabs">
      {(Object.keys(lenses) as (keyof typeof lenses)[]).map(k => {
        const active = k === (content ? "content" : lens);
        return <button key={k} className={active ? "on" : ""} aria-pressed={active} onClick={() => switchLens(k)}>{lenses[k]}</button>;
      })}
    </div>
    {content ? <ContentComparison original={original} analytics={ctx.analytics} accounts={[...ctx.accounts, ...extra]} tick={tick}/>
      : <AccountStrategies ctx={ctx} accounts={ctx.accounts} lens={lens} selected={selected} setSelected={setSelected}/>}
  </section>;
}

function AccountStrategies({ ctx, accounts, lens, selected, setSelected }: {
  ctx: Ops; accounts: readonly AccountView[]; lens: CompareLens; selected: string; setSelected: (v: string) => void;
}) {
  const [posts, setPosts] = useState<PostRow[]>([]);
  const [sort,sortBy]=useViewState("ops.sort","delta");
  const [expanded,expand]=useViewState("ops.post","");
  const [saving,save]=useState(false);
  const propose=async(post:PostRow,evidence:string)=>{
    if(saving)return;
    save(true);
    try{
      const id=[post.accountId,post.publishedAt??post.readAt,Array.from(post.title).slice(0,60).join("")].join("/");
      const work=await ctx.insights.submit(post.accountId,"post."+id,"idea","延伸选题 · "+Array.from(post.title).slice(0,140).join(""),evidence);
      if(work&&work.state!=="idea"){
        ctx.toast("这篇作品已有创作记录，可从账号内容中查看");
        ctx.navigation.account(post.accountId,"content");
      }else ctx.insights.today(work?.id);
    } catch(error){ctx.toast(String(error),true)}
    finally{save(false)}
  };
  const [issue,fail]=useState(false);
  useEffect(() => { let live=true; ctx.analytics.posts().then(rows=>{if(live){setPosts(rows);fail(false)}}).catch(()=>{if(live){setPosts([]);fail(true)}});return ()=>{live=false}; }, [ctx.analytics.posts, accounts]);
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
  const latest = new Map<string,PostRow>();
  for(const row of posts) if((latest.get(row.accountId)?.readAt ?? -Infinity)<row.readAt) latest.set(row.accountId,row);
  const latestPost = (accountId:string)=>latest.get(accountId);
  const engagement = (post?: PostRow) => post && post.likes != null && post.saves != null && post.comments != null ? post.likes + post.saves + post.comments : null;
  return <>
    {lens!=="all" && <div className="ops-group-filter"><button className={selected === "all" ? "on" : ""} onClick={() => setSelected("all")}>全部 {accounts.length}</button>{groups.map(([key, group]) => <button key={key} className={selected === key ? "on" : ""} onClick={() => setSelected(key)}>{group.label} <b>{group.accounts.length}</b></button>)}</div>
    }
    {shown.map(([key, group]) => {
      const value=(a:AccountView)=>sort==="score"?engagement(latestPost(a.id)):sort==="ratio"?latestPost(a.id)?.vsUsual:a.delta;
      const rows = [...group.accounts].sort((a,b) => (value(b) ?? -Infinity) - (value(a) ?? -Infinity));
      const heading=(key:string,label:string)=><button className="ops-link" aria-pressed={sort===key} onClick={()=>sortBy(key)}>{label}{sort===key?" ↓":""}</button>;
      const max = Math.max(1, ...rows.map(a => engagement(latestPost(a.id)) ?? 0));
      return <section className="ops-panel ops-compare-group" key={key}>
        <div className="ops-panel-head">
          <h3>{group.label} · {rows.length}</h3>
          <span className="dim">粉丝 {fans(total(rows.map(a => a.followers)))}　近 24 小时 {signed(total(rows.map(a => a.delta)))}</span>
          <button className="btn sm" onClick={() => ctx.insights.discuss(rows.map(a => a.id), "讨论" + group.label + "的运营方向",
            rows.map(a => [a.handle, a.platformName, a.region === "cn" ? "国内" : "海外", "粉丝 " + fans(a.followers), "近 24 小时 " + signed(a.delta), a.topic].filter(Boolean).join(" · ")).join("\n"))}>
            <Icon name="chat"/> 带这组数据讨论
          </button>
        </div>
        {issue?<p role="alert">暂时无法读取作品数据 <button className="ops-link" onClick={ctx.refresh}>重试</button></p>:null}
        <div className="ops-compare-table">
          <div className="ops-compare-row ops-labels">
            <span>账号</span><span>粉丝</span>{heading("delta","近 24 小时")}<span>近 7 天</span>
            {heading("score","作品互动")}{heading("ratio","相对平时")}<span>手机 · 区域</span><span>状态</span>
          </div>
          {rows.map(a => {
            const post = latestPost(a.id);
            const score = engagement(post);
            const evidence=post?[a.handle,a.platformName,post.title,new Date(post.readAt).toLocaleString()+" 采集",
              "点赞 "+(post.likes??"—")+"、评论 "+(post.comments??"—")+"、收藏 "+(post.saves??"—"),
              post.vsUsual!=null?"合计为平时的 "+post.vsUsual.toFixed(1)+" 倍":"无历史基准"].join(" · "):"";
            return <div key={a.id}><div className="ops-compare-row" tabIndex={-1} id={"compare-"+a.id} data-row={a.id}>
              <button className="ops-link" title={a.goal} onClick={() => ctx.navigation.account(a.id)}><Identity a={a}/></button>
              <b>{fans(a.followers)}</b>
              <span className={tone(a.delta)}>{signed(a.delta)}</span>
              <span><Spark data={a.trend}/></span>
              <span className="ops-score">
                {score == null || !post ? "—" : <><button className="ops-link" title={post.title+" · 查看依据和下一步"}
                  aria-expanded={expanded===a.id} onClick={()=>expand(expanded===a.id?"":a.id)}>{score.toLocaleString()} ↗</button>
                  <i><i style={{width: 100 * score / max + "%"}}/></i></>}
              </span>
              <span>{post?.vsUsual!=null?post.vsUsual.toFixed(1)+" 倍":"—"}</span>
              <button className="ops-link" onClick={() => ctx.navigation.previewPhone(a.phoneId)}>{a.phone} · {a.region === "cn" ? "国内" : "海外"}</button>
              <Status a={a}/>
            </div>
            {post && score!=null && expanded===a.id && <div className="ops-evidence">
              <span>{evidence}</span>
              <button className="btn sm" onClick={()=>ctx.insights.discuss([a.id],"讨论《"+post.title+"》",evidence)}>带数据讨论</button>
              <button className="btn sm" disabled={!post.title||saving} onClick={()=>propose(post,evidence)}>加入今天做选题</button>
              <small>仅创建建议，需确认后才起草。平台指标口径可能不同，单篇数据无法解释增长原因。</small>
            </div>}</div>;
          })}
        </div>
        <small>取最近采集的单篇作品，条长表示赞评藏合计。点互动量查看依据和下一步，点列名按数值降序排列。</small>
      </section>;
    })}
    {!groups.length && <div className="ops-muted">暂无账号</div>}
  </>;
}

function WorkflowView({ ctx, skills }: { ctx: Ops; skills: SkillCard[] }) {
  return <section className="ops-workflows"><div className="tpl">{skills.map(s => { const k = s.id.split(".").pop() ?? ""; const rate = s.runs30d ? Math.round(s.ok30d / s.runs30d * 100) : null; return <article className="tpc" key={s.id}><div className="h"><span className="ic3"><Icon name={ICON[k] ?? "spark"} size={16}/></span><b>{s.title}</b><span className="dim mono" style={{ marginLeft: "auto", fontSize: "var(--text-xs)" }}>v{s.version}</span></div><p>{s.about}</p><div className="rr">{rate != null ? `近 30 天 ${s.runs30d} 次 · 成功率 ${rate}%` : "还没跑过"}</div><div className="dim" style={{ fontSize: "var(--text-xs)" }}>{schedText(s.schedule)}</div><div className="f"><span className={`st ${s.accounts.length ? "ok" : "fx"}`}>{s.accounts.length ? `${s.accounts.length} 个号在用` : "已有流程"}</span><button className="btn sm" onClick={() => ctx.tasks.create(s.id, k === "publish" ? "pub" : "rep")}>交给 Loop</button></div></article>})}{skills.length === 0 && <div className="dim">这个空间还没有流程</div>}</div></section>;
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
  const [original,keep] = useState<Record<string, LiveView["comments"][number]>>({});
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
  const send = async (c:LiveView["comments"][number], text?:string) => { try { await ctx.comments.send(c.draftId, text, original[c.draftId]??c); ctx.toast(text ? "已按修改稿排队，等待发送" : "已排队，等待发送"); reload(); ctx.refresh(); } catch(e) { ctx.toast(String(e), true); } };
  return <div><div className="lvh"><span className="pd or" /><b>互动增长</b> · {l.title ? `「${l.title}」` : ""} · {l.handle}{l.publishedAt ? ` · 发布 ${ago(l.publishedAt)}` : ""}<span style={{ flex: 1 }} /><span className="dim">按账号授权回复</span></div><div className="lvg"><div className="card lvm"><h4>互动速度对比</h4><div className="vel"><div><b>{pace ? `×${pace.toFixed(1)}` : "—"}</b><span>互动速度<br />对比平时</span></div>{l.series.length > 1 ? <svg width={W} height={H} viewBox="0 0 300 90">{l.median != null && <line x1={10} x2={W - 10} y1={Y(l.median)} y2={Y(l.median)} stroke="var(--fg3)" strokeDasharray="3 3" />}<path d={l.series.map((p,i) => `${i ? "L" : "M"}${X(p[0])} ${Y(p[1])}`).join("")} fill="none" stroke="var(--orange)" strokeWidth="2" /></svg> : <span className="dim" style={{ fontSize: 12 }}>读到第二次数据后画出走势</span>}</div><div className="kv"><span>赞评藏</span><b>{last ?? "—"}</b></div><div className="kv"><span>等你确认的评论</span><b style={{ color: pending ? "var(--orange)" : undefined }}>{pending} 条</b></div><div className="row2" style={{ marginTop: 10 }}><button className="btn sm" onClick={() => ctx.navigation.previewPhone(l.phoneId)}>看手机</button><button className="btn sm gh" onClick={() => ctx.navigation.account(l.accountId)}>账号详情</button></div></div><div className="card lvc"><h4>评论区 · 最新记录<span>{pending} 条待确认</span></h4>{ordered.map(c => <div key={c.draftId} className="lcm"><div className="q"><b>{c.user || "粉丝"}</b>{c.text}<span className="dim mono" style={{ marginLeft: "auto", fontSize: "var(--text-xs)" }}>{hhmm(c.at)}</span></div>{c.status === "pending" ? <div className="hold">{edit[c.draftId] === undefined ? <div className="dr"><small>Loop 的草稿 · 等你确认</small>{c.reply}</div> : <div className="dr"><small>你的改法</small><input className="tin" style={{ padding: "6px 10px", fontSize: 13 }} value={edit[c.draftId]} onChange={e => setEdit({ ...edit, [c.draftId]: e.target.value })} /></div>}<div className="acts">{edit[c.draftId] === undefined ? <><button className="btn sm pri" onClick={() => send(c)}>通过</button><button className="btn sm" onClick={() => {keep({...original,[c.draftId]:c});setEdit({ ...edit, [c.draftId]: c.reply })}}>改一下</button><button className="btn sm gh" onClick={async () => { try { await ctx.comments.drop(c.draftId,c); reload(); ctx.refresh(); } catch(e) { ctx.toast(String(e), true); } }}>不回</button></> : <button className="btn sm pri" onClick={() => send(c, edit[c.draftId])}>发送并教它</button>}</div></div> : <div className="rp2"><small>Loop · {c.status === "dropped" ? "没有回" : c.status === "edited" ? "已确认修改稿" : "已确认回复"}</small>{c.status === "dropped" ? "—" : c.reply}</div>}</div>)}</div></div></div>;
}

const KIND_C: Record<string, string> = { publish: "var(--orange)", reply_comments: "var(--blue)", read_stats: "var(--mint)", warmup: "var(--amber)", morning_check: "var(--violet)" };

/** 日历 (prototype `#o-cal`): each account's week — posts, and what Loop runs on its phone. */
function Calendar({ ctx, accounts, tick }: { ctx: Ops; accounts: readonly AccountView[]; tick: number }) {
  const [off, setOff] = useViewState("ops.week",0);
  const [items, setItems] = useState<CalItem[]>([]);
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const from = day0.getTime() + off * 7 * 86_400_000 - ((day0.getDay() + 6) % 7) * 86_400_000;
  useEffect(() => {
    let current = true;
    ctx.calendar(from).then(rows => { if (current) setItems(rows); })
      .catch(e => { if (current) ctx.toast(String(e), true); });
    return () => { current = false; };
  }, [from, tick]);
  const days = Array.from({ length: 7 }, (_, i) => new Date(from + i * 86_400_000));
  const WD = ["日", "一", "二", "三", "四", "五", "六"];
  return (
    <div className="calg">
      <div className="calnote">
        {Object.entries(TASK).map(([k, l]) => <span key={k}><i style={{ background: KIND_C[k] }} />{l}</span>)}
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
  const labels: Record<string, string> = { planned: "计划", scheduled: "已排期", draft: "待确认", failed: "失败", done: "已完成", published: "已发布" };
  return <>
    <div className="c0">
      <button className="ops-link" title={"手机 " + a.phone} onClick={() => ctx.navigation.account(a.id)}><Identity a={a}/></button>
    </div>
    {days.map(d => {
      const end = d.getTime() + 86_400_000;
      const list = items.filter(x => x.at >= d.getTime() && x.at < end).sort((x,y) => x.at - y.at);
      return <div key={d.getTime()}>
        {list.map((item, i) => {
          const done = item.status === "done" || item.status === "published";
          const title = item.title || TASK[item.kind] || "任务";
          const status = labels[item.status] ?? item.status;
          const color = item.status === "failed" ? "var(--red)" : KIND_C[item.kind] ?? "var(--blue)";
          return <button key={i} onClick={() => ctx.navigation.calendarItem(item)} className={done ? "cp2 done" : "cp2"}
            style={{ "--c": color } as React.CSSProperties} title={title + " · " + status}>
            <small>{hhmm(item.at)} {done ? "✓" : status}</small>
            {title}
          </button>;
        })}
      </div>;
    })}
  </>;
}
