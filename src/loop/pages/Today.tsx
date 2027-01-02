import {discussion,phase} from "../cycle";
import {SavedNote} from "./GettingStarted";
import {useEditBuffer} from "../useEditBuffer";
import {participation, replyVersion, webAttention} from "../operations";
import "./experience.css";
import {DeviceSignals} from "../ui/DeviceHealth";
import { RoutineTips } from "../routines/Panel";
import { dailyBrief, attentionRank, repeatedQuestion } from "../brief";
import { Logo, type LogoMood } from "../ui/Logo";
import { ReplyRulesEditor } from "../ui/Assigned";
import { type JobTask } from "../api";
import { useEffect, useState } from "react";
import { useViewState } from "../../../spaces/sdk";
import { dateLabel, skillTitle, type AccountDetail, type AccountView, type AskView, type DraftView, type RunView, type TodayView, ago, fans, signed, STATUS, loop } from "../api";
import { featured, goalProgress, postDiscussion, when, workStatus } from "../operations";
import type { Ctx } from "../LoopApp";
import { WebTasks, liveWork } from "../ui/WebWork";
import { bindingStatus, webFollowers, type Binding } from "../browser";
import { AppIcon, Avatar, platformName } from "../ui/Platform";
import { Sheet } from "../ui/Sheet";
import { Icon } from "../ui/icons";
import { AccountLink } from "../ui/AccountLink";
import { useSessionDraft } from "../useSessionDraft";
import { decide } from "./chatStore";
import { phoneDecision } from "../phoneDecision";
import { Progress } from "./Progress";
import { FollowerGoal, FollowerTrend } from "../ui/FollowerMetrics";
import { LoopFlow } from "../ui/LoopFlow";
import { UserError } from "../ui/developerMode";

function AskShot({ ask }: { ask: AskView }) {
  const path: string | undefined = ask.payload?.shot;
  const [src, setSrc] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  useEffect(() => {
    setSrc(null); if (!path) return;
    let alive = true;
    loop.stepShot(path).then((s) => alive && setSrc(s)).catch(() => alive && setSrc(null));
    return () => { alive = false; };
  }, [path]);
  if (!path || !src) return null;
  return <><button className="shot-thumb" onClick={() => setBig(true)} title="放大当时的画面"><img src={src} alt="当时的画面"/></button>{big && <Sheet icon="▯" title="当时手机上的画面" sub={`${ago(ask.payload.shotAt ?? ask.createdAt)} · ${ask.title}`} width={420} onClose={() => setBig(false)}><img className="ask-shot" src={src} alt="当时手机上的画面" /></Sheet>}</>;
}



type ReviewMode = "on-demand" | "daily" | "issues" | "silent";
function OperationsReview({ ctx, data, brief, mode, setMode }: {
  ctx: Ctx; data: TodayView; brief: ReturnType<typeof dailyBrief>;
  mode: ReviewMode; setMode: (mode: ReviewMode) => void;
}) {
  const {headline,issues}=brief;
  const review=headline+" "+data.sentence;
  const alert = !!data.failed24h || issues.length > 0;
  return <section className={`ops-review report-card ${alert ? "has-alert" : ""}`} id="review" aria-labelledby="review-title">
    <div className="review-heading">
      <Icon name={alert ? "warning" : "clock"} size={17}/>
      <h2 id="review-title">运营回顾</h2>
      <small>过去 24 小时</small>
      <span className="sp"/><WeekButton ctx={ctx}/>
    </div>
    <p className="review-lead">{review}</p>
    <details open={mode === "daily"}>
      <summary>回顾详情<Icon name="chevronDown" size={14}/></summary>
      <p className="review-full">{review}</p>
      <div className="review-actions">
        <button className="plain review-discuss" onClick={() => ctx.openChat({ key: "ops.review", title: "过去 24 小时运营回顾", evidence: review })}>让 Loop 解释</button>
        <label className="review-mode">汇报方式
          <select value={mode} onChange={(e) => { const next = e.target.value as ReviewMode; setMode(next); localStorage.setItem("loop.review-mode", next); }}>
            <option value="on-demand">按需查看</option>
            <option value="daily">每天打开</option>
            <option value="issues">只看异常</option>
            <option value="silent">静默记录</option>
          </select>
        </label>
      </div>
    </details>
  </section>;
}

function ExecutionTimeline({ctx, runs, hasExecutions}:{ctx:Ctx; runs:RunView[]; hasExecutions:boolean}) {
  const now=Date.now();
  const start=now-24*60*60*1000;
  const items=runs
    .map(run=>({run,at:run.endedAt??run.startedAt??run.plannedAt??0}))
    .filter(x=>x.at>=start&&x.at<=now)
    .sort((a,b)=>a.at-b.at)
    .slice(-8);
  const position=(at:number)=>Math.min(98,Math.max(2,(at-start)/(now-start)*100));
  let lastLabel = -Infinity;
  const open=(run:RunView)=>ctx.go({page:"today",focus:"progress",reviewResult:run.status==="failed"?"failed":"done",task:{kind:"run",id:run.id}});
  return <section className="execution-timeline" aria-labelledby="execution-timeline-title">
    <div className="execution-timeline-head">
      <div><h2 id="execution-timeline-title">执行时间线</h2><small>过去 24 小时</small></div>
      <button className="plain" onClick={()=>ctx.go({page:"today",focus:"progress"})}>查看全部</button>
    </div>
    {items.length ? <div className="execution-track" role="list" aria-label="过去 24 小时执行记录">
      <i className="execution-now" aria-hidden="true" />
      {items.map(({run,at})=>{
        const failed=run.status==="failed";
        // Reserve room for HH:mm at the narrowest side-by-side width.
        const crowded=position(at)-lastLabel<11;
        if (!crowded) lastLabel=position(at);
        const label=`${run.handle??"未关联账号"} · ${skillTitle(run.skillId)} · ${when(at)}`;
        return <button key={run.id} className={`execution-marker ${failed?"failed":"done"} ${crowded?"dot-only":""}`} style={{left:`${position(at)}%`}}
          title={label} aria-label={label} onClick={()=>open(run)} role="listitem">
          <i aria-hidden="true"/><span>{when(at).slice(-5)}</span>
        </button>;
      })}
      <div className="execution-scale" aria-hidden="true">
        <span>昨天</span>
        {[18,12,6].map(hours=><span key={hours}>{when(now-hours*3600000).slice(-5)}</span>)}
        <span>现在</span>
      </div>
    </div> : <p className="execution-empty">{hasExecutions?"暂未获取这段时间的执行明细":"过去 24 小时暂无执行记录"}</p>}
  </section>;
}

type TodayBucket = "需处理" | "待确认" | "待回复" | "机会";
type TodayMatrixRow = { id:string; handle:string; status:string; counts:Record<TodayBucket,number> };
const todayBuckets:TodayBucket[] = ["需处理","待确认","待回复","机会"];

function TodayAccountMatrix({rows,onSelect}:{rows:TodayMatrixRow[];onSelect:(bucket:TodayBucket,id:string)=>void}) {
  if (!rows.length) return null;
  return <section className="today-account-matrix" aria-labelledby="today-account-matrix-title">
    <div className="today-account-matrix-head">
      <div><h2 id="today-account-matrix-title">账号待办</h2><small>点数字查看对应事项</small></div>
      <span className="today-matrix-note">数量 · 状态</span>
    </div>
    <div className="today-matrix" aria-label="各账号待办数量">
      <div className="today-matrix-head-row"><span>账号</span>{todayBuckets.map(bucket=><span key={bucket}>{bucket}</span>)}</div>
      {rows.map(row=><div className="today-matrix-row" key={row.id}>
        <div className="today-matrix-account"><b>{row.handle}</b>{row.status && <small className={row.status === "异常" ? "is-alert" : ""}>{row.status}</small>}</div>
        {todayBuckets.map(bucket=>{
          const count=row.counts[bucket];
          return count ? <button key={bucket} type="button" className={`today-matrix-cell ${bucket === "需处理" ? "is-alert" : ""}`} aria-label={`${row.handle}，${bucket} ${count} 件`} onClick={()=>onSelect(bucket,row.id)}>{count}</button>
            : <span key={bucket} className="today-matrix-zero" aria-label={`${row.handle}，${bucket} 0 件`}>—</span>;
        })}
      </div>)}
    </div>
  </section>;
}

function TodayConclusionBand({ctx,data,pending,matrix,onMatrixSelect}:{ctx:Ctx;data:TodayView;pending:number;matrix:TodayMatrixRow[];onMatrixSelect:(bucket:TodayBucket,id:string)=>void}) {
  const {done24h:done,failed24h:failed}=data;
  const total=done!=null && failed!=null ? done+failed : null;
  const rate=total && done!=null ? Math.round(done/total*100) : null;
  const openPending=()=>{
    ctx.go({page:"today",focus:"participate"});
    requestAnimationFrame(()=>document.querySelector<HTMLElement>("#participate [data-row]")?.focus({preventScroll:true}));
  };
  return <section className="today-conclusion-band" aria-label="今天结论">
    <div className="today-conclusion-metrics">
      <button className="conclusion-metric done" onClick={()=>ctx.go({page:"today",focus:"progress",reviewResult:"done"})}>
        <small>已完成</small><strong>{done?.toLocaleString()??"—"}</strong><span>过去 24 小时</span>
      </button>
      <button className={`conclusion-metric ${failed?"failed":""}`} onClick={()=>ctx.go({page:"today",focus:"progress",reviewResult:"failed"})}>
        <small>失败</small><strong>{failed?.toLocaleString()??"—"}</strong><span>需要核对</span>
      </button>
      <button className={`conclusion-metric ${pending?"attention":""}`} onClick={openPending}>
        <small>待处理</small><strong>{pending.toLocaleString()}</strong><span>等你决定</span>
      </button>
      <div className="conclusion-rate"><small>完成率</small><strong>{rate==null?"—":`${rate}%`}</strong><span>{total?`${total} 次执行`:"暂无可比记录"}</span></div>
    </div>
    <div className="today-execution-mix" role="img" aria-label={`过去 24 小时完成 ${done??0} 项，失败 ${failed??0} 项，待处理 ${pending} 项`}>
      <div className="today-execution-mix-bar" aria-hidden="true">
        <i className="done" style={{width:total ? `${(done??0)/total*100}%` : "0%"}} />
        <i className="failed" style={{width:total ? `${(failed??0)/total*100}%` : "0%"}} />
      </div>
      <div className="today-execution-mix-labels"><span><i className="done"/>完成 {done??"—"}</span><span><i className="failed"/>失败 {failed??"—"}</span><span><i className="pending"/>待处理 {pending}</span></div>
    </div>
    <ExecutionTimeline ctx={ctx} runs={data.recent} hasExecutions={!!done || !!failed}/>
    <TodayAccountMatrix rows={matrix} onSelect={onMatrixSelect}/>
    {data.accounts.length > 0 && <LoopFlow ctx={ctx} data={data}/>}
  </section>;
}

function WeekButton({ctx}:{ctx:Ctx}){
  const [open,show]=useState(false);
  const [week,set]=useState<import("../api").WeeklyReview>();
  const [error,fail]=useState("");
  const [retry,again]=useState(0);
  useEffect(()=>{
    if(!open)return;
    let active=true;
    fail("");set(undefined);
    loop.weeklyReview().then(w=>{if(active)set(w)}).catch(e=>{if(active)fail(String(e))});
    return ()=>{active=false};
  },[open,retry]);
  const ideas=week?(ctx.today?.cycle?.work??[]).filter(w=>w.history.some(h=>h.state==="idea")
    && w.history.some(h=>h.at>=week.since&&["waiting","approved","declined","tracking","reviewed"].includes(h.state))):[];
  return <><button className="plain" onClick={()=>show(true)}>近 7 天复盘</button>
    {open&&<Sheet icon={<Icon name="today" size={20}/>} title="近 7 天执行复盘" width={590} onClose={()=>show(false)}
      sub={week?"从 "+when(week.since)+" 至本次查询 · 手机执行记录":"手机执行记录"}>
      {error?<p role="alert">无法读取周报 · <UserError error={error}/> <button className="btn sm" onClick={()=>again(n=>n+1)}>重试</button></p>
        :week?<div className="weekly">
          <h3>{week.completed?"完成 "+week.completed+" 次，其中 "+week.prompted+" 次曾请求人工处理":"本期还没有完成的执行"}</h3>
          {!!week.completed&&<div className="week-track" role="img" aria-label={"请求人工处理 "+week.prompted+" 次，未记录人工请求 "+(week.completed-week.prompted)+" 次"}><i style={{width:100*week.prompted/week.completed+"%"}}/></div>}
          <p>未记录人工请求 {week.completed-week.prompted} 次 · 已发评论回复 {week.replies} 条</p>
          <p>账本记录费用 ¥{week.cost>0&&week.cost<0.01?"＜0.01":week.cost.toFixed(2)} · 全部任务合计</p>
          <h3>执行失败 {week.failures} 次</h3>
          <small>按尝试次数统计，含后续恢复的记录。以下列出同一账号和任务失败至少两次的前五项。</small>
          {week.repeated.map(r=><div className="row2" key={JSON.stringify([r.accountId,r.skill])}>
            <b>{r.handle||"未关联账号"} · {skillTitle(r.skill)}</b><span>{r.count} 次</span>
            {r.accountId && ctx.identities.some(a=>a.id===r.accountId)&&<button className="plain" onClick={()=>ctx.go({page:"acct",id:r.accountId!,tab:"jobs"})}>查看运营安排</button>}
          </div>)}
          <h3>选题跟进</h3>
          <small>{ideas.length?"从今天的记录中列出本周有进展的选题，最多显示 5 项。互动数据取最近一次采集。":"今天的记录里还没有本周进入创作、审核或跟踪阶段的选题。"} </small>
          {ideas.slice(0,5).map(w=>{
            const measurement=w.metrics.reduce<typeof w.metrics[number]|undefined>((last,m)=>!last||last.at<m.at?m:last,undefined);
            return <details key={w.id}>
              <summary>{w.handle} · {w.title||w.topic} · {phase[w.state]||"待核对"}</summary>
              <p>{w.evidence}</p>
              <p>{w.files.length} 份素材 · {w.verification||"无公开证据"}</p>
              <p>{measurement?when(measurement.at)+" · 赞 "+measurement.likes+" · 评论 "+measurement.comments+" · 收藏 "+measurement.saves:"暂无单篇表现数据"}</p>
              <button className="plain" onClick={()=>{show(false);ctx.openChat(discussion(w))}}>带上创作记录讨论</button>
            </details>
          })}
          <button className="btn sm" onClick={()=>{show(false);ctx.openChat({key:"review.week."+week.since,title:"近 7 天执行复盘",
            evidence:"近 7 天，完成 "+week.completed+" 次，其中 "+week.prompted+" 次曾请求人工处理，失败尝试 "+week.failures+" 次，已发评论回复 "+week.replies+" 条，账本合计 "+week.cost.toFixed(2)+" 元。反复失败的任务："+week.repeated.map(r=>(r.handle??"")+" "+skillTitle(r.skill)+" "+r.count+" 次").join("、"),
            prompt:"帮我分析哪些任务最值得调整，先给建议，不修改安排。"})}}>带这份记录讨论</button>
        </div>:<p role="status">正在读取执行记录…</p>}
    </Sheet>}</>;
}

const human = ["verify","pay","face","login"];
export function AskRow({ctx,ask:a}:{ctx:Ctx;ask:AskView}) {
  const [busy,setBusy]=useState(false);
  const [later,setLater]=useSessionDraft("snooze."+a.id,false);
  const p=ctx.phones.find(x=>x.id===a.phoneId);
  const held=p && ctx.taken.includes(p.id);
  const payload=a.payload ?? {};
  const memory=payload.memoryId;
  const proposal=payload.proposal;
  const job=payload.job_id;
  const body=a.body??"";
  const verifiedFromBody=body.match(/当前账号为「([^」]+)」|显示昵称\s*「([^」]+)」/);
  const verifiedHandle=typeof payload.verifiedHandle === "string" ? payload.verifiedHandle.trim() : (verifiedFromBody?.[1] ?? verifiedFromBody?.[2] ?? "").trim();
  const identityMismatch=payload.issue === "identity_mismatch" || body.includes("身份不符") || body.includes("身份不一致") || body.includes("不一致");
  const account=ctx.today?.accounts.find(x=>x.id===a.accountId);
  const act=async(fn:()=>Promise<unknown>)=>{
    if(busy) return;
    setBusy(true);
    try {await fn(); ctx.refresh()} catch(e){ctx.toast(String(e),true)} finally {setBusy(false)}
  };
  const decision=phoneDecision(a);
  const failurePause=a.kind==="decide" && payload.failurePause===true;
  const talk=(prompt?:string)=>ctx.openChat(decision ?? {
    key:"ask:"+a.id+(prompt || ""), accountId:a.accountId ?? undefined,
    title:[a.handle,a.title].filter(Boolean).join(" · "), prompt,
    evidence:[a.body,proposal?.text,account && platformName(account.platform),account?.statusNote,p?.name,when(a.createdAt)].filter(Boolean).join(" · ")
  });
  const needsDevice=human.includes(a.kind);
  const takeover=needsDevice && p && <>
        <button className="btn sm or" disabled={busy} onClick={()=>act(async()=>{
          if(!held) await loop.takeover(p.id,true);
          ctx.pip(p.id);
        })}>{held?"查看画面":a.kind==="login"?"去登录":"人工操作手机"}</button>
        {held && !ctx.remoteControl[p.id] && <button disabled={busy} className="btn sm" onClick={()=>act(()=>loop.takeover(p.id,false))}>交还 Loop</button>}
    </>;
  const agree=async()=>{
    if(memory && !proposal) return loop.memoryConfirm(memory);
    if(memory && proposal?.op==="retire") await loop.deleteMemory(memory);
    else if(memory && proposal?.op==="update") await loop.memoryUpdate(memory,proposal.text);
    else if(job && ["sample","confirm","auto"].includes(payload.to)) await loop.setTrust(job,payload.to);
    else throw new Error("请在原工作中确认此建议");
    await loop.closeAsk(a.id,true);
  };
  const skipAsk=()=>act(async()=>{
    await loop.closeAsk(a.id,false);
    ctx.toast("已跳过这次核对");
  });
  const updateHandle=()=>{
    if (!account || !verifiedHandle || verifiedHandle===account.handle || !confirm(`把账号名更新为「${verifiedHandle}」？`)) return;
    void act(async()=>{
      await loop.renameAccount(account.id,verifiedHandle);
      await loop.closeAsk(a.id,false);
      ctx.toast(`已更新账号名 · ${verifiedHandle}`);
    });
  };
  const stateLabel=needsDevice?"需要处理":a.kind==="suggest"?"建议":"待确认";
  return <article className="inbox-item ask-compact" data-risk={needsDevice}>
    {payload.shot && <AskShot ask={a}/>}
    <div className="ask-compact-main"><div className="ask-compact-meta"><span className={`ask-state ${needsDevice?"red":a.kind==="suggest"?"violet":"amber"}`}><i aria-hidden="true"/>{stateLabel}</span><span>{!account && (a.accountId ? <AccountLink ctx={ctx} id={a.accountId} label={a.handle ?? "账号"}/> : (a.handle ?? p?.name ?? "Loop"))}{account && <AccountLink ctx={ctx} id={account.id} label={account.handle}/>}</span><span>· {ago(a.createdAt)}</span></div>
      <h3>{account && a.kind==="login" && a.title.startsWith(platformName(account.platform)) ? a.title.slice(platformName(account.platform).length).trim()||a.title : a.title}</h3>
      {!later && <p className="ask-compact-summary copy" title={a.body}>{a.body}</p>}
      {!later && failurePause && account?.status==="paused" && <small className="ask-compact-note">跳过只关闭提醒，账号仍会暂停。</small>}
    </div>
    <div className="op-actions">
      {later ? <button className="btn sm" onClick={()=>setLater(false)}>继续处理</button> : <>
      {identityMismatch && account && verifiedHandle && verifiedHandle!==account.handle && <button className="btn sm pri" disabled={busy} onClick={updateHandle}>更新账号名为「{verifiedHandle}」</button>}
      {decision ? <>
        {takeover}
        {payload.options.map((label:string)=><button key={label} className="btn sm" disabled={busy}
          onClick={()=>act(async()=>{const r=await decide(a.id,decision.threadId!,label);ctx.toast(r.text)})}>{label}</button>)}
      </> : failurePause ? <>
        {p && <button className="btn sm" onClick={()=>ctx.pip(p.id)}>查看手机</button>}
        {account?.status==="paused" && <button className="btn sm" disabled={busy} onClick={()=>{
          if(confirm("确认恢复「"+account.handle+"」？排队中的任务会继续执行，本次失败不会重试。"))void act(async()=>{
            await loop.resumeAccount(account.id);
            ctx.toast(account.handle+" 已恢复，排队中的任务将继续执行");
          });
        }}>恢复账号</button>}
        <button className="btn sm" disabled={busy} onClick={()=>act(async()=>{
          await loop.closeAsk(a.id,false);
          ctx.toast(account?.status==="paused"?"已跳过提醒，账号仍暂停，可在账号页恢复":"已跳过提醒");
        })}>跳过</button>
      </> : payload.content_id && payload.plannedAt && a.accountId ? <>
        <button className="btn sm" onClick={()=>ctx.go({page:"today",focus:"progress",task:{kind:"content",id:payload.content_id,item:{at:payload.plannedAt,accountId:a.accountId!,phoneId:a.phoneId??"",kind:"publish",title:a.title,status:"scheduled"}}})}>查看排期</button>
        <button className="btn sm" disabled={busy} onClick={()=>act(()=>loop.closeAsk(a.id,false))}>已读</button>
      </> : takeover ? takeover : (memory || job) ? <>
        <button className="btn sm pri" disabled={busy} onClick={()=>act(agree)}>同意</button>
        <button className="btn sm" onClick={()=>talk("帮我调整这项建议，确认前先别执行。")}>调整</button>
        <button className="btn sm" disabled={busy} onClick={()=>act(()=>memory && !proposal ? loop.memoryReject(memory) : loop.closeAsk(a.id,false))}>拒绝</button>
      </> : a.kind==="suggest" ? <>
        <button className="btn sm pri" onClick={()=>talk("请根据这条建议生成草稿，先给我审核。")}>让 Loop 生成</button>
        <button className="btn sm" onClick={()=>talk("我来配合创作，请列出需要我提供的资料。")}>我来配合</button>
        <button className="btn sm" disabled={busy} onClick={()=>act(()=>loop.closeAsk(a.id,false))}>暂不采纳</button>
      </> : <>
        {p && <button className="btn sm" onClick={()=>ctx.pip(p.id)}>查看手机</button>}
        <button className="btn sm" disabled={busy} onClick={()=>{if(confirm("确认已处理此项，并允许相关等待任务继续？")) void act(()=>loop.closeAsk(a.id,true))}}>已处理并继续</button>
      </>}
      <button className="btn sm gh" onClick={()=>talk()}>讨论</button>
      <button className="btn sm gh" onClick={()=>setLater(true)}>稍后</button>
      {!decision && !failurePause && !memory && !job && <button className="btn sm gh" disabled={busy} onClick={skipAsk}>跳过这次</button>}
      </>}
    </div>
  </article>
}

function CommentShot({d}:{d:DraftView}) {
  const path=d.context?.shot;
  const [src,setSrc]=useState<string>();
  const [open,setOpen]=useState(false);
  useEffect(()=>{
    let live=true;
    setSrc(undefined);
    if(path) loop.stepShot(path).then(s=>{if(live)setSrc(s)}).catch(()=>{if(live)setSrc("")});
    return ()=>{live=false};
  },[path]);
  if(!path || src==="") return <small>{path?"截图已不可用":"未留存截图"}</small>;
  if(!src) return <small>正在读取截图…</small>;
  const c=d.context.comment, cover=d.context.cover;
  return <>
    <button className={cover?.size>0?"comment-shot has-cover":"comment-shot"} onClick={()=>setOpen(true)} title="放大原评论截图">
      {cover?.size>0 ? <div className="comment-cover">
        <img src={src} alt="原笔记封面" style={{width:100*cover.width/cover.size+"%",left:-100*cover.x/cover.size+"%",top:-100*cover.y/cover.size+"%"}}/>
      </div> : <img src={src} alt={d.handle+" · "+c.user+" 的评论截图"}/>}
      <span>原评论截图</span>
    </button>
    {open && <Sheet icon="▯" title={d.handle+" · "+(c.postTitle||"原评论截图")}
      sub={when(d.context.shotAt||d.createdAt)+" 采集 · "+c.user+" · "+c.text} width={760} onClose={()=>setOpen(false)}>
      <img className="comment-original" src={src} alt="采集时的原评论卡片"/>
    </Sheet>}
  </>;
}

export function DraftRow({ctx,d}:{ctx:Ctx;d:DraftView}) {
  const buffer=useEditBuffer("review."+d.id,d.text,replyVersion(d));
  const {value:text,change:edit,conflict}=buffer;
  const [failure,fail]=useState("");
  const [busy,setBusy]=useState(false);
  const [dropOpen,setDropOpen]=useState(false);
  const [dropReason,setDropReason]=useState("");
  const reply=d.kind==="reply", comment=d.context?.comment;
  const [job,setJob]=useState<JobTask>();
  const makeRule=async()=>{
    try {
      const a=await loop.assigned(d.accountId,null);
      const j=a.jobs.find(j=>j.skillId==="xhs.reply_comments");
      if(j) setJob(j);
      else ctx.toast("请先为该账号添加回评论任务",true);
    } catch(e){ctx.toast(String(e),true)}
  };
  const submit=async(send:boolean,from?:HTMLTextAreaElement,reasonOverride?:string)=>{
    if(conflict || (send && (!text.trim() || d.context?.needsSource))) return;
    const fields=Array.from(from?.closest(".reply-flow")?.querySelectorAll<HTMLTextAreaElement>("textarea")??[]);
    const next=from && fields[fields.indexOf(from)+1];
    if(busy) return;
    setBusy(true);
    fail("");
    try {
      const current=(await loop.today()).drafts.find(x=>x.id===d.id);
      if(!current || replyVersion(current)!==replyVersion(d)) throw Error("原稿已变化或已处理，请核对最新状态");
      if(send) await loop.sendDraft(d,text);
      else await loop.dropDraft(d,reasonOverride||undefined);
      buffer.discard();
      const switched=next && next.dataset.account!==d.accountId;
      const notice=send?d.handle+" · 已排队，等待发送"+(text!==d.text?" · 修改已记入本账号回复示例":""):"已放弃本条回复";
      ctx.toast(switched ? notice+"。下一条将使用 "+next.dataset.handle : notice);
      if(next && document.activeElement===from){
        if(switched) next.closest<HTMLElement>("[data-row]")?.focus();
        else next.focus();
      }
    } catch(e){fail(String(e));setBusy(false)}
    finally{ctx.refresh()}
  };
  const title=reply?"评论回复":"内容审核";
  return <article className="inbox-item">
    <div>
      {reply ? <div className="comment-source">
        <div>
          <div className="comment-account"><AccountLink ctx={ctx} id={d.accountId} label={d.handle}/>
            <small>{comment?.note || title} · {comment?.time ? "采集时显示 "+comment.time : ago(d.createdAt)}</small></div>
          {comment?.postTitle ? <div className="comment-post">《{comment.postTitle}》</div> :
            !(comment?.hasCover && d.context?.shot) && <div className="comment-post">未识别到笔记标题</div>}
          <h3><b>{comment?.user || "未知用户"}</b>　{comment?.text || "原评论暂不可用"}</h3>
          {comment?.quote && <div className="comment-quote">{comment.quote}</div>}
          <small className="comment-reason">{d.context?.needsSource?"旧草稿 · 下次巡检会尝试补充来源":d.context?.reviewReason || "待你确认"}</small>
        </div>
        <CommentShot key={d.context?.shot} d={d}/>
      </div> : <><small><AccountLink ctx={ctx} id={d.accountId} label={d.handle}/> · {title} · {ago(d.createdAt)}</small><h3>{d.text}</h3></>}
      {failure && !conflict && <p className="down" role="alert">{failure.replace(/^Error: /,"")}</p>}
      {conflict && <div className="review-conflict" role="alert">
        <b>原稿已变化 · 发送已暂停</b>
        <p>最新原稿　{d.text}</p>
        <button className="btn sm" onClick={()=>{buffer.discard();fail("")}}>使用最新原稿</button>
        <small>下方是你的修改，可先复制保留。</small>
      </div>}
      {reply && <textarea data-account={d.accountId} data-handle={d.handle} placeholder="写下你的回复" aria-label={"回复 "+(comment?.user ?? d.handle)} rows={2} value={text} readOnly={busy||conflict} onKeyDown={e=>{
        if(e.key==="Enter" && (e.ctrlKey||e.metaKey||localStorage.getItem("loop.reply.enter")==="1") && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode!==229){
          e.preventDefault();
          if(!e.repeat) void submit(true,e.currentTarget);
        }
      }} onChange={e=>edit(e.target.value)}/>}
    </div>
    <div className="op-actions">
      {reply ? <>
        <small className="reply-as">使用 {d.handle} 回复{ctx.nav.page!=="today"&&<><br/>{localStorage.getItem("loop.reply.enter")==="1"?"回车发送":"Ctrl / ⌘ + 回车发送"}</>}</small>
        {ctx.phones.some(p=>p.id===d.phoneId)&&<button className="btn sm gh" onClick={()=>ctx.pip(d.phoneId)}>核对原评论</button>}
        {d.context?.needsSource ?
          <button className="btn sm" onClick={()=>ctx.go({page:"acct",id:d.accountId,tab:"jobs"})}>去执行巡检</button> :
          <button className="btn sm pri" title={"使用 "+d.handle+" 发送 · Ctrl + Enter"} disabled={!text.trim() || busy || conflict} onClick={()=>submit(true)}>发送</button>}
        {dropOpen ? <div className="drop-draft">
          <input aria-label="不回复原因" placeholder="可填写原因（选填）" value={dropReason} disabled={busy} onChange={e=>setDropReason(e.target.value)} />
          <button className="btn sm" disabled={busy||conflict} onClick={()=>submit(false,undefined,dropReason.trim())}>确认不回复</button>
          <button className="btn sm gh" disabled={busy} onClick={()=>{setDropOpen(false);setDropReason("")}}>取消</button>
        </div> : <button className="btn sm" disabled={busy||conflict} onClick={()=>setDropOpen(true)}>不回复</button>}
        <button className="plain" onClick={()=>ctx.openMemory(d.accountId,undefined,true)}>账号记忆</button>
        {comment?.text && <button className="btn sm gh" disabled={busy} onClick={makeRule}>设为问答</button>}
      </> : <button className="btn sm pri" onClick={()=>ctx.go({page:"acct",id:d.accountId,tab:"content",draftId:d.id})}>审核文案</button>}
      <button className="btn sm gh" onClick={()=>ctx.openChat({key:"draft:"+d.id,accountId:d.accountId,title:d.handle+" · "+title,
        evidence:[comment?.postTitle,comment?.note,comment?.user,comment?.text,comment?.quote,d.context?.reviewReason,reply?text:d.text,when(d.createdAt)].filter(Boolean).join("\n")})}>讨论</button>
      {job && <ReplyRulesEditor ctx={ctx} job={job} seed={{questions:[comment.text],answer:text}} onClose={()=>setJob(undefined)} onSaved={()=>ctx.refresh()}/>}
    </div>
  </article>
}

function SingleSummary({ctx,a}:{ctx:Ctx;a:AccountView}) {
  const [detail,setDetail]=useState<AccountDetail>();
  useEffect(()=>{
    let active=true;
    loop.account(a.id).then(d=>{if(active)setDetail(d)}).catch(()=>{if(active)setDetail(undefined)});
    return ()=>{active=false};
  },[a.id,ctx.today?.updatedAt]);
  if(!detail) return null;
  const best=featured(detail), goal=a.goal;
  const latest=[...detail.runs].reverse().find(x=>x.endedAt);
  return <div className="op-block card">
    <div className="op-line"><b>运营目标</b> {goal || "尚未设置"} <FollowerGoal goal={goal} followers={a.followers}/></div>
    {a.trend.filter(n=>n!=null).length>1 && <details><summary>近 7 天粉丝明细</summary>
      <div className="op-line">{a.trend.map((n,i)=>n==null?null:(i===6?"今天":(6-i)+" 天前")+" "+n.toLocaleString()).filter(Boolean).join(" · ")}</div>
    </details>}
    {best && detail.snapshot?.posts[best.index] && <button className="plain op-line" onClick={()=>ctx.openChat(postDiscussion(detail,best.index))}>
      「{best.title}」赞评藏为其余内容中位数的 {best.ratio} 倍 · 讨论</button>}
    {latest && <button className="plain op-line" onClick={()=>ctx.trace(latest.id)}>{when(latest.endedAt)} {skillTitle(latest.skillId)} · {ctx.today?.cycle?.work.some(w=>w.runId===latest.id&&w.verification)?"已核实公开":workStatus(latest)}</button>}
  </div>
}

function Roster({ctx,accounts}:{ctx:Ctx;accounts:AccountView[]}) {
  const [filter,set]=useViewState("today-roster","");
  const bindings=ctx.browser.data?.bindings??[];
  const rows:{id:string;handle:string;platform:string;phone?:AccountView;web?:Binding;rank:number}[]=accounts.map(a=>({
    id:a.id,handle:a.handle,platform:a.platform,phone:a,
    web:bindings.find(b=>!b.standalone&&b.accountId===a.id),rank:attentionRank(a)
  }));
  for(const web of bindings.filter(b=>b.standalone)){
    rows.push({id:web.id,handle:web.handle,platform:web.platform,phone:undefined,web,rank:web.alert||!web.valid?0:3});
  }
  const query=filter.trim().toLowerCase();
  const visible=rows.sort((a,b)=>a.rank-b.rank||Math.abs(b.phone?.delta??0)-Math.abs(a.phone?.delta??0))
    .map(row=>{
      const sample=row.phone?.followers==null&&row.web?.valid?webFollowers(row.web):undefined;
      return {...row,sample,trend:sample?.trend??row.phone?.trend??[]};
    })
    .filter(({handle,platform,phone,web})=>[handle,platformName(platform),phone?.personaName,phone?.statusNote,web?.identity,web&&"浏览器",web&&bindingStatus(web)].join(" ").toLowerCase().includes(query));
  const hasTrend=visible.some(({trend})=>trend.filter(n=>n!=null).length>1);
  const hasDelta=visible.some(({phone})=>phone?.delta!=null);
  const measured=visible.filter(({phone,sample})=>phone?.followers!=null || sample).length;
  return <aside id="performance" className="card roster" data-trend={hasTrend} data-measured={!!measured}>
    <div className="op-heading"><h2>账号</h2><small>{query?visible.length+" / ":""}{rows.length}</small><span className="sp"/>
      {ctx.installed.includes("ops") && <button className="plain" onClick={()=>ctx.go({page:"space",id:"ops",tab:"accounts"})}>横向对比</button>}
      <button className="plain" onClick={()=>ctx.go({page:"acct"})}>管理</button>
    </div>
    {(rows.length>6 || filter) && <input type="search" aria-label="筛选账号" value={filter} placeholder="按账号、平台或状态筛选" onChange={e=>set(e.target.value)}/>}
    {measured<visible.length && <p className="roster-guide">{!measured?"账号已添加。":"部分账号还没有粉丝记录。"}点开账号可查看数据来源和读取方式。</p>}
    {!!visible.length && <div className="roster-labels">
      <span>名称</span><span className="roster-device">登录设备</span>
      {!!measured && <span className="roster-value">{hasDelta ? "粉丝 / 约 24h" : "粉丝"}</span>}
      {hasTrend && <span className="roster-trend">近 7 天</span>}<span>动态</span>
    </div>}
    {visible.map(({phone:a,web,id,handle,platform,rank,sample,trend})=>{
      const name=ctx.phones.find(p=>p.id===a?.phoneId)?.name;
      const meta=[a&&(name||platformName(platform)),web&&"浏览器"].filter(Boolean).join(" + ");
      const at=sample?.at??a?.followersAt;
      const status=a&&rank===0?STATUS[a.status]:web&&(!web.valid||web.alert)?bindingStatus(web):a?.needsYou?a.needsYou+" 件待办":
        a?.status==="hot"?"互动增长":(a?.delta??0)<0?"粉丝下降":at?ago(at)+"更新":web?bindingStatus(web):platformName(platform);
      return <div className="roster-row" key={id} data-rank={rank}
        title={[handle,meta,a&&a.status!=="new"&&a.statusNote,a&&(goalProgress(a.goal,a.followers)||a.goal),at&&"采集于 "+when(at)].filter(Boolean).join(" · ")}>
        {a?<Avatar a={a} size={28}/>:<AppIcon id={platform} size={28}/>}
        <button className="plain roster-who" onClick={()=>ctx.go({page:"acct",id,tab:"ov"})}><b>{handle}</b><small>{meta}</small></button>
        {!!measured && <strong className="roster-value">{sample?<>{sample.value}<small>浏览器</small></>:a?.followers==null?<small>未记录</small>:fans(a.followers)}
          {a?.delta!=null && <small className={a.delta<0?"down":"up"}>{signed(a.delta)}</small>}</strong>}
        {hasTrend && (trend.filter(n=>n!=null).length>1?<FollowerTrend data={trend}/>:<span className="roster-trend dim">{trend.some(n=>n!=null)?"1 天":""}</span>)}
        {a?.needsYou ? <button className="plain direct-todos" onClick={()=>ctx.go({page:"acct",id,tab:"ov",focus:"account-inbox"})}><em>{rank===0?status+" · "+a.needsYou:status}</em></button> :
          rank<3?<em>{status}</em>:<small className="roster-update">{status}</small>}
      </div>;
    })}
    {!visible.length && <p className="dim">没有匹配的账号 <button className="plain" onClick={()=>set("")}>清除筛选</button></p>}
    {rows.length===1 && visible.length===1 && accounts.length===1 && <SingleSummary ctx={ctx} a={accounts[0]}/>}
  </aside>;
}

import { CycleCard, desktop } from "../ui/CycleCard";
export function Today({ctx,data,tick,records,mood}:{ctx:Ctx;data:TodayView|null;tick:number;records:boolean;mood?:LogoMood}) {
  if(!data) return <div className="page dim">正在读取运营记录…</div>;
  return <TodayLoaded ctx={ctx} data={data} tick={tick} records={records} mood={mood}/>;
}

function TodayLoaded({ctx,data,tick,records,mood}:{ctx:Ctx;data:TodayView;tick:number;records:boolean;mood?:LogoMood}) {
  const [mode, setMode] = useState<ReviewMode>(() => {
    const saved = localStorage.getItem("loop.review-mode");
    return saved === "daily" || saved === "issues" || saved === "silent" ? saved : "on-demand";
  });
  const [selection,choose]=useViewState("inbox-filter","全部");
  const [quick,quickSend]=useState(()=>localStorage.getItem("loop.reply.enter")==="1");
  const brief = dailyBrief(data,ctx.identities.length);
  const {summary,lead,news,count,issues,result}=brief;
  const progress=()=>ctx.go({page:"today",focus:"progress"});
  const missed=ctx.scheduled.filter(p=>p.error).length;
  const hasAccounts = ctx.identities.length > 0;
  const webWork = ctx.browser.data?.work?.filter(liveWork) ?? [];
  const attention=webWork.filter(webAttention);
  const pending = participation(data,webWork).total;
  const clear = !records && !count && hasAccounts && !webWork.length;
  const alert = !!data.failed24h || issues.length > 0;
  const showReview = (data.accounts.length>0 || !!data.done24h || !!data.failed24h || !!pending) && mode !== "silent" && (mode !== "issues" || alert);
  const highlightFailures = !pending && !issues.length && !missed && showReview && !!data.failed24h;
  const review = showReview && <OperationsReview ctx={ctx} data={data} brief={brief} mode={mode} setMode={setMode}/>;
  const face = alert || missed || ctx.browser.error ? "concerned" : !pending && (lead || data.done24h) ? "happy" : "calm";
  const asks=[...data.asks].sort((a,b)=>Number(human.includes(b.kind))-Number(human.includes(a.kind)));
  const actions={...desktop(ctx),grouped:true};
  const card=(id:string)=>{
    const w=data.cycle?.work.find(w=>w.id===id||w.draftId===id);
    return w?<CycleCard w={w} actions={actions}/>:null;
  };
  const category=(a:AskView)=>{
    const w=data.cycle?.work.find(w=>w.id===a.id);
    if(human.includes(a.kind)||w?.state==="failed")return "需处理";
    if(w?.state==="idea"||w?.state==="strategy")return "机会";
    return "待确认";
  };
  const matrix:TodayMatrixRow[]=data.accounts.map(account=>{
    const counts:Record<TodayBucket,number>={"需处理":0,"待确认":0,"待回复":0,"机会":0};
    data.asks.filter(a=>a.accountId===account.id).forEach(a=>counts[category(a) as TodayBucket]++);
    data.drafts.filter(d=>d.accountId===account.id).forEach(d=>counts[d.kind==="reply"?"待回复":"待确认"]++);
    return {id:account.id,handle:account.handle,status:account.status==="bad"||account.status==="paused"?"异常":"",counts};
  }).filter(row=>row.status||Object.values(row.counts).some(Boolean));
  const selectMatrix=(bucket:TodayBucket,id:string)=>{
    choose(bucket);
    requestAnimationFrame(()=>document.getElementById("todo-"+id)?.scrollIntoView({block:"start"}));
  };
  const categories=[
    {name:"需处理",n:asks.filter(a=>category(a)==="需处理").length},
    {name:"待确认",n:asks.filter(a=>category(a)==="待确认").length+data.drafts.filter(d=>d.kind!=="reply").length},
    {name:"待回复",n:data.drafts.filter(d=>d.kind==="reply").length},
    {name:"机会",n:asks.filter(a=>category(a)==="机会").length},
    {name:"网页",n:attention.length}
  ].filter(g=>g.n);
  const selected=categories.some(g=>g.name===selection)?selection:"全部";
  useEffect(()=>{
    if(selection!==selected&&!(selection==="网页"&&!ctx.browser.data)){
      choose("全部");
      ctx.toast("当前分组已清空，显示全部待办");
    }
  },[selection,selected,ctx.browser.data,choose,ctx.toast]);
  const show=(name:string)=>selected==="全部"||selected===name;
  const replies=show("待回复")?data.drafts.filter(d=>d.kind==="reply"):[];
  const question=repeatedQuestion(replies);
  const entries=[...asks.filter(a=>show(category(a))).map(a=>({id:a.id,owner:a.accountId,row:card(a.id)??<AskRow ctx={ctx} ask={a}/> })),
    ...data.drafts.filter(d=>show("待确认")&&d.kind!=="reply").map(d=>({id:d.id,owner:d.accountId,row:card(d.id)??<DraftRow ctx={ctx} d={d}/> }))];
  const marked=(data.desktopBookmarks??[]).flatMap(id=>{
    const row=[...data.asks,...data.drafts].find(d=>d.id===id);
    return row?[row]:[];
  });
  const groups=new Map<string,typeof entries>();
  for (const item of entries) {
    const key=item.owner || "other";
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(item);
  }
  return <div className="page daily">
    <header>
      <div className="today-title-line">
        <Logo size={36} mood={mood} face={face}/>
        <div className="today-brief">
        <h1 className="lead" aria-live="polite">今天 <span>{pending ? `${pending} 件待办`
            : issues.length ? "需要检查异常" : missed ? "有排期未执行"
            : highlightFailures ? `过去 24 小时有 ${data.failed24h} 项执行失败`
            : ctx.browser.error ? "浏览器状态待核对" : !ctx.identities.length ? "欢迎，今天想做点什么？"
            : webWork.some(w=>w.state==="running") ? "网页任务还在进行" : webWork.some(w=>w.state==="paused") ? "网页任务已暂停" : webWork.length ? "网页任务正在排队" : "已处理完"}</span></h1>
          {highlightFailures && <span>待办已清空</span>}
          {hasAccounts && <span>{summary}</span>}
          {lead && <button className={issues.length ? "plain" : "plain good-news"} onClick={()=>ctx.go({page:"acct",id:lead.id})}>{lead.handle} {news}</button>}
          {hasAccounts && !showReview && result && <span>过去 24 小时{result}</span>}
        </div>
      </div>
      <div className="op-heading brief-sub">
        <div className="seg">
          <button className={records ? "" : "on"} aria-pressed={!records} onClick={()=>ctx.go({page:"today",focus:"participate"})}>待办 · {pending}</button>
          <button className={records ? "on" : ""} aria-pressed={records} onClick={progress}>任务与记录</button>
        </div>
        {!records && !!missed && <button className="btn sm" onClick={progress}>{missed} 条分发排期未执行 · 查看原因</button>}
        {ctx.installed.includes("business") && <button className="plain" onClick={()=>ctx.go({page:"space",id:"business",tab:"today"})}>{ctx.businessCount?"商务有 "+ctx.businessCount+" 人待回复 · ":""}打开商务</button>}
        {!showReview&&hasAccounts&&<WeekButton ctx={ctx}/>}
        {hasAccounts && <SavedNote ctx={ctx}/>}
        <div className="brief-update">
          <span>{dateLabel(data.updatedAt)} {when(data.updatedAt).slice(-5)} 更新</span>
          <button className="plain" onClick={ctx.refresh}>刷新</button>
        </div>
      </div>
      {!records && categories.length>0 && <nav className="triage" aria-label="按待办类型筛选">
        {[{name:"全部",n:pending},...categories].map(({name,n})=><button key={name} aria-pressed={selected===name} onClick={()=>{
          choose(name);
          const list=document.getElementById("participate");
          list?.scrollTo(0,0);
          if(list?.parentElement?.scrollTop) list.scrollIntoView({block:"start"});
        }}>{name} <b>{n}</b></button>)}
      </nav>}
    </header>
    <div className={clear ? "desk inbox-clear" : "desk"}>
    {!records && <TodayConclusionBand ctx={ctx} data={data} pending={pending} matrix={matrix} onMatrixSelect={selectMatrix}/>}
    <div className="day-column" id="participate" hidden={records} tabIndex={-1}>
      {selected==="全部" && marked.length>0 && <section className="card op-block"><h2>手机留给电脑 · {marked.length}</h2>
        {marked.map(row=><div className="row2" key={row.id}>
          <button className="plain bookmark-link" onClick={()=>ctx.go({page:"today",focus:"desktop-row-"+row.id})}>
            {row.handle} · {"title" in row?row.title:"核对内容"} →</button>
          <button className="plain" onClick={async()=>{try{await loop.desktopBookmark(row.id,false);ctx.refresh()}catch(e){ctx.toast(String(e),true)}}}>取消标记</button>
        </div>)}
      </section>}
      {show("网页") && <WebTasks ctx={ctx} items={attention}/>}
      {selected==="全部"&&ctx.phones.length>0&&<DeviceSignals ctx={ctx} tick={tick} compact/>}
      {!ctx.identities.length && !ctx.browser.data && !ctx.browser.error && <p role="status">正在读取账号…</p>}
      {ctx.browser.error && <section className="card op-block" role="alert">浏览器账号暂时无法读取。<button className="plain" onClick={ctx.refresh}>重试</button></section>}
      {!ctx.identities.length && !ctx.browser.error && !!ctx.browser.data && <section className="card op-block"><h2>接入第一个账号</h2><div className="row2">
        <SavedNote ctx={ctx} create/>
        <button className="btn sm" onClick={()=>ctx.go({page:"first",tab:"connect"})}>接入手机</button>
        <button className="btn sm" onClick={()=>ctx.go({page:"browser"})}>用浏览器添加账号</button>
        <button className="plain" onClick={()=>ctx.openChat()}>先和 Loop 聊聊</button>
      </div></section>}

      {clear && review}
      {[...groups].map(([key,items])=>{
        const a=data.accounts.find(x=>x.id===key);
        const phone=ctx.phones.find(x=>x.id===a?.phoneId);
        const replyCount=replies.filter(d=>d.accountId===key).length;
        const row=(item:typeof entries[number])=><div key={item.id} data-row={item.id} tabIndex={-1}>{item.row}</div>;
        return <div className="card inbox account-work" key={key} id={"todo-"+key} tabIndex={-1}>
          {a&&<div className="work-head">
            <button className="plain work-account account-link" onClick={()=>ctx.go({page:"acct",id:key})}>
              <Avatar a={a} size={32}/><span><b>{a.handle}</b><small>{[a.personaName!==a.handle.replace(/^@/,"")&&a.personaName,phone?.name].filter((x,i,xs)=>x&&xs.indexOf(x)===i).join(" · ")}</small></span>
            </button><span className="sp"/><small>{items.length} 项{replyCount>0&&<button className="plain reply-link" onClick={()=>{
                const draft=replies.find(d=>d.accountId===key);
                if(draft)ctx.go({page:"today",focus:"desktop-row-"+draft.id});
              }}>＋{replyCount} 条回复</button>}</small>
          </div>}
          {items.map(row)}
        </div>
      })}
      {replies.length>0 && <div className="card inbox account-work reply-flow">
        <div className="work-head"><b>{replies.length} 条回复等你确认</b><span className="sp"/><small>{quick?"Shift + 回车换行":"Ctrl + 回车发送"}</small>
          <label className="quick-review"><input type="checkbox" checked={quick} onChange={e=>{
            quickSend(e.target.checked);localStorage.setItem("loop.reply.enter",e.target.checked?"1":"0");
          }}/>回车连续发送</label></div>
        {question && <p className="reply-question">{question.handle} 有 {question.count} 条待回评论在问同一个问题「{question.text}」</p>}
        {replies.map((d,i)=><div key={d.id} data-row={d.id} tabIndex={-1}
          id={!groups.has(d.accountId)&&replies.findIndex(r=>r.accountId===d.accountId)===i?"todo-"+d.accountId:undefined}>
          <DraftRow ctx={ctx} d={d}/></div>)}
      </div>}
      {selected==="全部" && <WebTasks ctx={ctx} items={webWork.filter(w=>!webAttention(w))}/>}
      {!records && selected==="全部" && <RoutineTips ctx={ctx}/>}
    </div>
    {records && <Progress ctx={ctx} tick={tick} data={data}/>}
    {hasAccounts && <div className="day-column day-summary">
      {!clear && alert && !records && review}
      <Roster ctx={ctx} accounts={data.accounts}/>
      {!clear && (!alert || records) && review}
    </div>}
    </div>
  </div>;
}
