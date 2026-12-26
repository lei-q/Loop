import {DeviceSignals} from "../ui/DeviceHealth";
import { RoutineTips } from "../routines/Panel";
import { dailyBrief, attentionRank } from "../brief";
import { ReplyRulesEditor } from "../ui/Assigned";
import { type JobTask } from "../api";
import { useEffect, useState } from "react";
import { useViewState } from "../../../spaces/sdk";
import { dateLabel, skillTitle, type AccountDetail, type AccountView, type AskView, type DraftView, type TodayView, ago, fans, signed, STATUS, loop } from "../api";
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


type TodayMood = "anxious" | "listening" | "joyful" | "pleased" | "bright";

function moodForToday(data: TodayView, count: number, issues: AccountView[], missed: number) {
  if (missed || (data.failed24h ?? 0) > 0) return "anxious" as const;
  if (issues.length) return "listening" as const;
  if (count) return "listening" as const;
  if (data.accounts.some(a => a.status === "hot" || (a.delta ?? 0) > 0)) return "joyful" as const;
  if ((data.done24h ?? 0) > 0) return "pleased" as const;
  return "bright" as const;
}

function TodayMoodFace({ mood, day }: { mood: TodayMood; day: number }) {
  const variant = Math.abs(day) % 3;
  const eyes = mood === "joyful" || mood === "pleased"
    ? variant === 1 ? <><path d="M8 18q4 5 8 0"/><path d="M36 18q4 5 8 0"/></>
      : <><path d="M8 17q4-5 8 0"/><path d="M36 17q4-5 8 0"/></>
    : <><circle cx="12" cy="17" r={mood === "anxious" ? 4.8 : 3.8}/><circle cx="40" cy="17" r={mood === "anxious" ? 4.8 : 3.8}/></>;
  const brows = mood === "anxious" ? <><path d="m6 8 13 3"/><path d="m46 8-13 3"/></>

    : <><path d="m7 9 11-1"/><path d="m33 8 11 1"/></>;
  const mouth = mood === "anxious" ? <path d="M19 34q7-6 14 0"/>
    : mood === "listening" ? <ellipse cx="26" cy="33" rx={variant === 2 ? 5 : 3.5} ry={variant === 2 ? 6 : 4}/>
    : <path d="M18 31q8 9 16 0"/>;
  return <svg className={`today-mood today-mood-${mood}`} viewBox="0 0 52 44" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={`Loop 今天是${mood === "anxious" ? "担心" : mood === "listening" ? "倾听" : mood === "joyful" ? "开心" : mood === "pleased" ? "满意" : "有好主意"}的表情`}>
    {mood === "bright" && <><path d="M26 2v5M7 12l4 3M45 12l-4 3" stroke="var(--mint)"/></>}
    {brows}{eyes}{mouth}
    {mood === "anxious" && variant === 2 && <path d="M46 26q3 4 0 8" stroke="var(--blue)"/>}
  </svg>;
}

type ReviewMode = "on-demand" | "daily" | "issues" | "silent";
function OperationsReview({ ctx, data, records, brief, mode, setMode }: {
  ctx: Ctx; data: TodayView; records: boolean; brief: ReturnType<typeof dailyBrief>;
  mode: ReviewMode; setMode: (mode: ReviewMode) => void;
}) {
  const {headline,issues,count}=brief;
  const {done24h: done, failed24h: failed} = data;
  const total = done != null && failed != null ? done + failed : 0;
  const review=headline+" "+data.sentence;
  const alert = !!failed || issues.length > 0;
  const metric = (kind:"done"|"failed"|"pending", label:string, value:number|undefined) => {
    const pending = kind === "pending";
    const content = <><small>{label}{!!value && <Icon name="arrowRight" size={14}/>}</small>
      <b className={kind === "failed" && value ? "down" : undefined}>{value?.toLocaleString() ?? "—"}</b></>;
    if (!value) return <span className="review-metric">{content}</span>;
    const open = () => {
      if (!pending) {
        ctx.go({page:"today", focus:"progress", reviewResult:kind});
      } else if (records) {
        ctx.go({page:"today", focus:"participate"});
      } else {
        const first = document.querySelector<HTMLElement>("#participate [data-row]");
        first?.scrollIntoView({block:"nearest"});
        first?.focus({preventScroll:true});
      }
    };
    return <button className="review-metric" onClick={open}
      aria-label={pending ? `查看当前待确认的 ${value} 项` : `查看过去 24 小时${label}的 ${value} 项`}>
      {content}
    </button>;
  };
  return <section className={`ops-review report-card ${alert ? "has-alert" : ""}`} id="review" aria-labelledby="review-title">
    <div className="review-heading">
      <Icon name={alert ? "warning" : "clock"} size={17}/>
      <h2 id="review-title">运营回顾</h2>
      <small>过去 24 小时</small>
    </div>
    <div className="review-breakdown">
      <div className="review-results">
        {metric("done", "完成", done)}
        {metric("failed", "失败", failed)}
        {total > 0 && <div className="review-split" role="img" aria-label={`过去 24 小时完成 ${done} 项，失败 ${failed} 项`}>
          {!!done && <i style={{flexGrow:done}}/>}
          {!!failed && <i className="failed" style={{flexGrow:failed}}/>}
        </div>}
      </div>
      {metric("pending", "当前待确认", count)}
    </div>
    <details open={mode === "daily"}>
      <summary>回顾详情<Icon name="chevronDown" size={14}/></summary>
      <p>{review}</p>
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
  return <article className="inbox-item" data-risk={needsDevice}>
    {payload.shot && <AskShot ask={a}/>}
    <div><small>{!account && (a.accountId ? <AccountLink ctx={ctx} id={a.accountId} label={a.handle ?? "账号"}/> : (a.handle ?? p?.name ?? "Loop"))}{!account && " · "}{needsDevice?"等待人工处理":a.kind==="suggest"?"建议":"等待确认"} · {ago(a.createdAt)}</small>
      <h3>{account && a.kind==="login" && a.title.startsWith(platformName(account.platform)) ? a.title.slice(platformName(account.platform).length).trim()||a.title : a.title}</h3>{!later && <div className="copy">{a.body}</div>}
      {!later && failurePause && account?.status==="paused" && <small>跳过只关闭提醒，账号仍会暂停。</small>}
    </div>
    <div className="op-actions">
      {later ? <button className="btn sm" onClick={()=>setLater(false)}>继续处理</button> : <>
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
  const [text,edit]=useSessionDraft("reply."+d.id,d.text);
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
    if(send && (!text.trim() || d.context?.needsSource)) return;
    const fields=Array.from(from?.closest(".reply-flow")?.querySelectorAll<HTMLTextAreaElement>("textarea")??[]);
    const next=from && fields[fields.indexOf(from)+1];
    if(busy) return;
    const reason=send ? "" : reasonOverride ?? prompt("确认不回复？可填写原因作为今后的规则，取消则保留草稿。");
    if(reason===null) return;
    setBusy(true);
    try {
      if(send) await loop.sendDraft(d.id,text===d.text ? undefined : text);
      else await loop.dropDraft(d.id,reason || undefined);
      ctx.toast(send?(text===d.text?"已排队，等待发送":"已按修改稿排队，等待发送"):"已放弃本条回复");
      if(!send){setDropOpen(false);setDropReason("");}
      if(next && document.activeElement===from) next.focus();
      ctx.refresh();
    } catch(e){ctx.toast(String(e),true);setBusy(false)}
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
      {reply && <textarea placeholder="写下你的回复" aria-label={"回复 "+(comment?.user ?? d.handle)} rows={2} value={text} readOnly={busy} onKeyDown={e=>{
        if(e.key==="Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode!==229){
          e.preventDefault();
          if(!e.repeat) void submit(true,e.currentTarget);
        }
      }} onChange={e=>edit(e.target.value)}/>}
    </div>
    <div className="op-actions">
      {reply ? <>
        {ctx.phones.some(p=>p.id===d.phoneId)&&<button className="btn sm gh" onClick={()=>ctx.pip(d.phoneId)}>核对原评论</button>}
        {d.context?.needsSource ?
          <button className="btn sm" onClick={()=>ctx.go({page:"acct",id:d.accountId,tab:"jobs"})}>去执行巡检</button> :
          <button className="btn sm pri" disabled={!text.trim() || busy} onClick={()=>submit(true)}>发送</button>}
        {dropOpen ? <div className="drop-draft">
          <input aria-label="不回复原因" placeholder="可填写原因（选填）" value={dropReason} disabled={busy} onChange={e=>setDropReason(e.target.value)} />
          <button className="btn sm" disabled={busy} onClick={()=>submit(false,undefined,dropReason.trim())}>确认不回复</button>
          <button className="btn sm gh" disabled={busy} onClick={()=>{setDropOpen(false);setDropReason("")}}>取消</button>
        </div> : <button className="btn sm" disabled={busy} onClick={()=>setDropOpen(true)}>不回复</button>}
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
      return <button className="roster-row" key={id} data-rank={rank} onClick={()=>ctx.go({page:"acct",id,tab:"ov"})}
        title={[handle,meta,a&&a.status!=="new"&&a.statusNote,a&&(goalProgress(a.goal,a.followers)||a.goal),at&&"采集于 "+when(at)].filter(Boolean).join(" · ")}>
        {a?<Avatar a={a} size={28}/>:<AppIcon id={platform} size={28}/>}
        <span className="roster-who"><b>{handle}</b><small>{meta}</small></span>
        {!!measured && <strong className="roster-value">{sample?<>{sample.value}<small>浏览器</small></>:a?.followers==null?<small>未记录</small>:fans(a.followers)}
          {a?.delta!=null && <small className={a.delta<0?"down":"up"}>{signed(a.delta)}</small>}</strong>}
        {hasTrend && (trend.filter(n=>n!=null).length>1?<FollowerTrend data={trend}/>:<span className="roster-trend dim">{trend.some(n=>n!=null)?"1 天":""}</span>)}
        {rank<3?<em>{status}</em>:<small className="roster-update">{status}</small>}
      </button>;
    })}
    {!visible.length && <p className="dim">没有匹配的账号 <button className="plain" onClick={()=>set("")}>清除筛选</button></p>}
    {rows.length===1 && visible.length===1 && accounts.length===1 && <SingleSummary ctx={ctx} a={accounts[0]}/>}
  </aside>;
}

import { CycleCard, desktop } from "../ui/CycleCard";
export function Today({ctx,data,tick,records}:{ctx:Ctx;data:TodayView|null;tick:number;records:boolean}) {
  const [mode, setMode] = useState<ReviewMode>(() => {
    const saved = localStorage.getItem("loop.review-mode");
    return saved === "daily" || saved === "issues" || saved === "silent" ? saved : "on-demand";
  });
  if(!data) return <div className="page dim">正在读取运营记录…</div>;
  const brief = dailyBrief(data,ctx.identities.length);
  const {summary,lead,news,count,issues,result}=brief;
  const progress=()=>ctx.go({page:"today",focus:"progress"});
  const missed=ctx.scheduled.filter(p=>p.error).length;
  const hasAccounts = ctx.identities.length > 0;
  const webWork = ctx.browser.data?.work?.filter(liveWork) ?? [];
  const webPending = webWork.filter(w=>["waiting","held","paused"].includes(w.state)).length;
  const clear = !records && !count && hasAccounts && !webWork.length;
  const alert = !!data.failed24h || issues.length > 0;
  const showReview = (data.accounts.length>0 || !!data.done24h || !!data.failed24h || !!count) && mode !== "silent" && (mode !== "issues" || alert);
  const highlightFailures = !count && !issues.length && !missed && showReview && !!data.failed24h;
  const review = showReview && <OperationsReview ctx={ctx} data={data} records={records} brief={brief} mode={mode} setMode={setMode}/>;
  const mood=moodForToday(data,count,issues,missed);
  const day=Math.floor(new Date(data.updatedAt).setHours(0,0,0,0)/86400000);
  const asks=[...data.asks].sort((a,b)=>Number(human.includes(b.kind))-Number(human.includes(a.kind)));
  const actions={...desktop(ctx),grouped:true};
  const card=(id:string)=>{
    const w=data.cycle?.work.find(w=>w.id===id||w.draftId===id);
    return w?<CycleCard w={w} actions={actions}/>:null;
  };
  const replies=data.drafts.filter(d=>d.kind==="reply");
  const entries=[...asks.map(a=>({id:a.id,owner:a.accountId,row:card(a.id)??<AskRow ctx={ctx} ask={a}/> })),
    ...data.drafts.filter(d=>d.kind!=="reply").map(d=>({id:d.id,owner:d.accountId,row:card(d.id)??<DraftRow ctx={ctx} d={d}/> }))];
  const groups=new Map<string,typeof entries>();
  for (const item of entries) {
    const key=item.owner || "other";
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(item);
  }
  return <div className="page daily">
    <header>
      <div className="today-title-line">
        <TodayMoodFace mood={mood} day={day}/>
        <div className="today-brief">
          <h1 className="lead" aria-live="polite">{count ? <><span>{count} 件事</span>需要你决定</>
            : issues.length ? "先检查异常账号" : missed ? "有排期未执行" : !ctx.identities.length ? "欢迎使用 Loop"
            : highlightFailures ? `过去 24 小时有 ${data.failed24h} 项执行失败` : "待办已清空"}</h1>
          {highlightFailures && <span>待办已清空</span>}
          {hasAccounts && <span>{summary}</span>}
          {lead && <button className="plain" onClick={()=>ctx.go({page:"acct",id:lead.id})}>{lead.handle} {news}</button>}
          {hasAccounts && !showReview && result && <span>过去 24 小时{result}</span>}
        </div>
      </div>
      <div className="op-heading brief-sub">
        <div className="seg">
          <button className={records ? "" : "on"} aria-pressed={!records} onClick={()=>ctx.go({page:"today",focus:"participate"})}>待办 · {count+webPending}</button>
          <button className={records ? "on" : ""} aria-pressed={records} onClick={progress}>任务与记录</button>
        </div>
        {!records && !!missed && <button className="btn sm" onClick={progress}>{missed} 条分发排期未执行 · 查看原因</button>}
        {ctx.installed.includes("business") && <button className="plain" onClick={()=>ctx.go({page:"space",id:"business",tab:"today"})}>{ctx.businessCount?"商务有 "+ctx.businessCount+" 人待回复 · ":""}打开商务</button>}
        <div className="brief-update">
          <span>{dateLabel(data.updatedAt)} {when(data.updatedAt).slice(-5)} 更新</span>
          <button className="plain" onClick={ctx.refresh}>刷新</button>
        </div>
      </div>
    </header>
    <div className={clear ? "desk inbox-clear" : "desk"}>
    <div className="day-column" id="participate" hidden={records} tabIndex={-1}>
      <WebTasks ctx={ctx} items={webWork}/>
      {ctx.phones.length>0&&<DeviceSignals ctx={ctx} tick={tick} compact/>}
      {!ctx.identities.length && !ctx.browser.data && !ctx.browser.error && <p role="status">正在读取账号…</p>}
      {ctx.browser.error && <section className="card op-block" role="alert">浏览器账号暂时无法读取。<button className="plain" onClick={ctx.refresh}>重试</button></section>}
      {!ctx.identities.length && !ctx.browser.error && !!ctx.browser.data && <section className="card op-block"><h2>接入第一个账号</h2><div className="row2">
        <button className="btn sm" onClick={()=>ctx.go({page:"first"})}>接入手机</button>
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
            </button><span className="sp"/><small>{items.length} 项{replyCount?"＋"+replyCount+" 条回复":""}</small>
          </div>}
          {items.map(row)}
        </div>
      })}
      {replies.length>0 && <div className="card inbox account-work reply-flow">
        <div className="work-head"><b>{replies.length} 条回复等你确认</b><span className="sp"/><small>回车发送并跳到下一条 · Shift + 回车换行</small></div>
        {replies.map((d,i)=><div key={d.id} data-row={d.id} tabIndex={-1}
          id={!groups.has(d.accountId)&&replies.findIndex(r=>r.accountId===d.accountId)===i?"todo-"+d.accountId:undefined}>
          <DraftRow ctx={ctx} d={d}/></div>)}
      </div>}
      {!records && <RoutineTips ctx={ctx}/>}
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
