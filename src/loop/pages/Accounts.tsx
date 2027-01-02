import { useEditBuffer } from "../useEditBuffer";
import { AccountInbox, CopyDraft, reviews } from "./AccountInbox";
import { BrowserAccount } from "./BrowserAccount";
import {sampleMetrics,type BrowserState} from "../browser";
import { PublishZone } from "../ui/PublishZone";
import { Experiments } from "../ui/Experiments";
import { Portrait } from "../ui/Portrait";
import { CycleCard, desktop } from "../ui/CycleCard";
import { type Work, cycle, phase } from "../cycle";
import { changeAvatar, Avatar, AppIcon, platformName } from "../ui/Platform";
import { useEffect, useState } from "react";
import { AccountDetail, AccountView, ago, fans, loop, signed, skillTitle, STATUS } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "../ui/Dropdown";
import { Sheet } from "../ui/Sheet";
import { postDiscussion, when, workStatus } from "../operations";
import { FollowerGoal, FollowerTrend } from "../ui/FollowerMetrics";
import { RemoveSheet, Rename } from "../ui/Manage";
import { AssignedPanel } from "../ui/Assigned";
import { Icon } from "../ui/icons";
import { capabilities, titles } from "../routines/model";
import { UserError } from "../ui/developerMode";

const TABS: [string, string][] = [["ov", "概况"], ["content", "内容"], ["jobs", "执行"], ["mem", "人设与记忆"]];
const KIND: Record<string, string> = { rule: "规矩", audience: "观众", pattern: "规律", lesson: "教训" };
const SRC: Record<string, string> = { you: "你说", data: "数据", loop: "Loop" };

/** 账号 (UI_SPEC §6): grouped list on the left, one account's home on the right. */
export function Accounts({ ctx, id, tab, tick, list, connection, focus, web, independent, activeWeb }: { ctx: Ctx; independent:BrowserState["bindings"]; activeWeb?:string; web?:BrowserState; id?: string; tab?: string; tick: number; list: AccountView[]; connection:string; focus?:string }) {
  const [detail, setD] = useState<AccountDetail | null>(null);
  const [t, setT] = useState(TABS.some(([k])=>k===tab)?tab!:"ov");
  const [removing, setRemoving] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const standalone=independent.find(b=>b.id===activeWeb)??(!list.length?independent[0]:undefined);
  const cur = standalone?undefined:id ?? list[0]?.id;
  const d = detail?.account?.id===cur ? detail : null;
  useEffect(() => {
    let live=true;
    if(cur) loop.account(cur).then(detail=>{if(live) setD(detail)}).catch(e=>{if(live) ctx.toast(String(e),true)});
    return ()=>{live=false};
  }, [cur,tick]);
  useEffect(()=>{ if(tab&&TABS.some(([k])=>k===tab)) setT(tab); },[tab,focus]);
  useEffect(()=>{if(focus && d) document.getElementById(focus)?.scrollIntoView({block:"center"});},[focus, !!d,t]);
  const groups = new Map<string, AccountView[]>();
  list.forEach(a => {
    const key = a.personaId === "dev" ? a.id : a.personaId;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  });
  const a = list.find(x=>x.id===d?.account?.id) ?? d?.account;
  const phone = ctx.phones.find((p) => p.id === a?.phoneId);
  const goal = a?.goal ?? "";
  const reload = () => cur && loop.account(cur).then(setD);
  const rename = async (handle: string) => {
    try { await loop.renameAccount(cur!, handle); ctx.toast(`已改名为「${handle}」`); reload(); ctx.refresh(); }
    catch (e) { ctx.toast(String(e), true); throw e; }
  };
  const refreshProfile = async () => {
    if (!a || profileBusy) return;
    setProfileBusy(true);
    try {
      await loop.refreshAccountProfile(a.id);
      ctx.toast("已开始更新账号资料");
      reload();
      ctx.refresh();
    } catch (e) { ctx.toast(String(e), true); }
    finally { setProfileBusy(false); }
  };
  const pending = reviews(ctx,cur).length;
  const scope = ctx.nav.focus==="device-accounts" ? {phoneId:ctx.nav.phoneId,focus:"device-accounts"} : {};
  return (
    <div className="acctpage">
      <aside className="acctlist">
        {[...groups].map(([g, xs]) => (
          <div key={g}>
            <div className="grp">{xs[0].personaId === "dev" ? "独立人设" : xs[0].personaName || "未命名人设"}</div>
            {xs.map((x) => (
              <button key={x.id} className={`a ${x.id === cur ? "on" : ""}`} onClick={() => ctx.go({ page: "acct", id: x.id, tab: t,...scope })}>
                <Avatar a={x}/>
                <div className="account-label"><div title={x.handle}>{x.handle}</div><div className="dim" style={{ fontSize: "var(--text-xs)" }}>{[x.followers!=null?fans(x.followers)+" 粉丝":"",web?.bindings.some(b=>b.accountId===x.id&&b.valid)?"浏览器":""].filter(Boolean).join(" · ")}</div></div>
                {x.needsYou > 0 && <span className="badge">{x.needsYou}</span>}
              </button>
            ))}
          </div>
        ))}
        {independent.length>0 && <div className="grp">浏览器账号</div>}
        {independent.map(b=>{
          const [first]=sampleMetrics(b.samples[0]);
          return <button key={b.id} className={"a "+(standalone?.id===b.id?"on":"")} onClick={()=>ctx.go({page:"acct",id:b.id})}>
            <AppIcon id={b.platform} size={30}/><div className="account-label"><div title={b.handle}>{b.handle}</div><small className="dim">{platformName(b.platform)} · {first?first.join(" "):"仅浏览器"}</small></div>
          </button>;
        })}

      </aside>
      <div className="page" data-active-id={cur??standalone?.id}>
        {standalone ? <>
          <div className="row2"><AppIcon id={standalone.platform} size={42}/><div><h2 className="h2">{standalone.handle}</h2><span className="dim">{platformName(standalone.platform)} · 仅浏览器</span></div></div>
          <BrowserAccount ctx={ctx} web={web} platform={standalone.platform} targetId={standalone.id}/>
          <p className="dim">{standalone.valid?"可通过浏览器发帖和读取创作者数据。":"关联已失效，请重新核对浏览器身份。"}手机互动和托管任务未启用。</p>
          <div className="row2">
            {standalone.valid&&<button className="btn" onClick={()=>ctx.go({page:"space",id:"broadcast",sourceAccountId:standalone.id})}>全平台分发</button>}
            {ctx.installed.includes("ops")&&<button className="btn" onClick={()=>ctx.go({page:"space",id:"ops"})}>查看运营数据</button>}
          </div>
        </>:!a || !d ? <div className="dim">选一个账号</div> : (
          <>
            <div className="row2">
              <div className="account-heading">
                <label className="avatar-pick" title="更换本机头像"><Avatar a={a} size={44} showPlatform={false}/><input hidden type="file" accept="image/png,image/webp,image/jpeg" onChange={e=>{const f=e.target.files?.[0];if(f)void changeAvatar(a.id,f).catch(()=>ctx.toast("头像保存失败",true));e.target.value=""}}/></label>
                <div className="account-identity">
                  <div className="account-title">
                    <h2 className="h2"><Rename value={a.handle} save={rename} title="点击修改账号名" /></h2>
                    {t==="ov" && <button type="button" className="ibtn profile-refresh" disabled={profileBusy} aria-busy={profileBusy}
                      title={profileBusy ? "正在更新账号资料" : a.profileStatus === "error" ? (a.profileError || "更新账号资料") : "更新平台头像和简介"}
                      aria-label="更新平台头像和简介" onClick={refreshProfile}><Icon name="refresh" size={16}/></button>}
                  </div>
                  <div className="account-device-meta dim">
                    <button className="ibtn account-platform" aria-label={platformName(a.platform)} title={"查看"+platformName(a.platform)+"绑定关系"}
                      onClick={()=>ctx.go({page:"apps",id:a.platform,accountId:a.id})}><AppIcon id={a.platform} size={22}/></button>
                    <span aria-hidden="true">/</span>
                    <button className="plain" title="查看手机与投屏" onClick={()=>ctx.go({page:"phones",id:a.phoneId,accountId:a.id})}>手机 {phone?.name ?? a.phoneId}</button>
                    <span aria-hidden="true">·</span>
                    <span>{ctx.taken.includes(a.phoneId) ? "接管中" : connection}</span>
                  </div>
                </div>
              </div>
              {t!=="jobs" && <div className="account-tools">
              {phone&&<button className="btn sm" onClick={()=>ctx.pip(phone.id)}>查看画面</button>}
              {a.status !== "ok" && a.status !== "new" && <span className={`st ${a.status}`}>{a.statusNote?.replace("接管中","建议关注评论") || STATUS[a.status]}</span>}
              {a.status === "paused" && <button className="btn sm pri" onClick={async () => { if(!confirm("恢复 "+a.handle+" 和排队中的任务？不会重做此前失败的任务。"))return; try { await loop.resumeAccount(a.id); ctx.toast(`${a.handle} 已恢复 · 排着的事会接着做`); reload(); ctx.refresh(); } catch (e) { ctx.toast(String(e), true); } }}>恢复这个号</button>}
              <button className="btn sm" onClick={() => ctx.openChat({key:"account:"+a.id,title:a.handle,accountId:a.id,evidence:[platformName(a.platform),a.status==="new"?"":a.statusNote, a.followers==null?"":"粉丝 "+fans(a.followers),"目标 "+(goal||"未设置"),...d.runs.slice(-3).map(x=>skillTitle(x.skillId)+" "+workStatus(x))].join(" · ")})}>讨论账号</button>
              <details key={a.id} className="account-more" onKeyDown={e=>{if(e.key==="Escape")e.currentTarget.open=false}}
                onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))e.currentTarget.open=false}}>
                <summary className="btn sm gh">更多</summary>
                <button className="btn sm danger" onClick={e=>{e.currentTarget.closest("details")!.open=false;setRemoving(true)}}>移除账号</button>
              </details>
              </div>}
            </div>
            {t==="ov" && <BrowserAccount ctx={ctx} web={web} platform={a.platform} account={a}/>}
            {removing && (
              <RemoveSheet kind="account" id={a.id} name={a.handle} toast={ctx.toast} onClose={() => setRemoving(false)}
                onDone={() => { loop.accounts().then((l) => { ctx.go({ page: "acct", id: l.find((x) => x.id !== a.id)?.id }); }); ctx.refresh(); }} />
            )}
            {tab&&!TABS.some(([k])=>k===tab)&&<p role="status">原页签不可用，已打开本账号概况。</p>}
            <div className="tabs">
              {TABS.map(([k, l]) => <button key={k} className={t === k ? "on" : ""} onClick={() => { setT(k); ctx.go({page:"acct",id:a.id,tab:k,...scope}) }}>{l}{k === "content" && pending > 0 && <span className="badge">{pending}</span>}</button>)}
            </div>
            {t==="ov" && <Overview detail={d} key={a.id} ctx={ctx} a={a} goal={goal} reload={reload}/>}
            {t==="content" && <AccountInbox ctx={ctx} detail={d} content/>}
            {t==="content" && (a.platform==="xhs" ? <ContentTab key={a.id+(focus??"")} ctx={ctx} d={d} reload={reload} initial={focus?.startsWith("post:")?focus.slice(5):""}/> :
              <><Experiments key={a.id} ctx={ctx} d={d} reload={reload}/><AccountWork ctx={ctx} id={a.id}/><div className="card op-block">按人设管理分发账号和原稿。 <button className="btn sm" onClick={()=>ctx.go({page:"space",id:"broadcast",sourceAccountId:a.id})}>打开分发</button></div></>)}
            {t==="jobs" && <AssignedPanel key={a.id} ctx={ctx} account={a} tick={tick} runs={d.runs}/>}
            {t === "mem" && <div key={a.id}>
              <MemoryTab ctx={ctx} d={d} reload={reload}/>
              <details className="account-portrait">
                <summary>账号画像与记忆来源</summary>
                <Portrait d={d} ctx={ctx} reload={reload}/>
              </details>
            </div>}
          </>
        )}
      </div>
    </div>
  );
}

function Overview({ ctx, a, goal, reload,detail }: { detail:AccountDetail;ctx: Ctx; a: AccountView; goal: string; reload: () => void }) {
  const edit=useEditBuffer("goal."+a.id,goal);
  const [editing,setEditing]=useState(edit.changed);
  const draft=editing?edit.value:null;
  const setDraft=(v:string|null)=>{setEditing(v!==null);if(v===null)edit.discard();else edit.change(v)};
  const [busy, setBusy] = useState(false);
  const [reading,setReading]=useState(false);
  const [requested,setRequested]=useState("");
  const readingRun=detail.runs.find(r=>r.skillId==="xhs.read_stats" && ["running","waiting","queued","yielded"].includes(r.status));
  const runId=readingRun?.id || (detail.runs.some(r=>r.id===requested)?"":requested);
  const readStats=async()=>{
    if(reading||runId)return;
    setReading(true);
    try {
      setRequested(await loop.runSkillNow("xhs.read_stats",a.phoneId,a.id,{}));
      ctx.toast("已安排读取一次，完成后会在这里更新");ctx.refresh();
    } catch(e){ctx.toast(String(e),true)}
    finally{setReading(false)}
  };
  const recentRead=[...detail.runs].reverse().find(r=>r.skillId==="xhs.read_stats");
  const canRead=a.platform==="xhs"&&!["bad","paused","need"].includes(a.status);
  const samples=a.trend.filter(n=>n!=null).length;
  const week = a.weekDelta, prev = a.previousWeekDelta;
  const saveGoal = async () => {
    if (draft === null || busy || edit.conflict) return;
    setBusy(true);
    try {
      const latest=await loop.account(a.id);
      if(latest.account?.id!==a.id||(latest.account.goal??"")!==goal){
        ctx.refresh();throw Error("账号或目标已变化，请重新核对");
      }
      await loop.setAccountGoal(a.id, draft.trim());
      setDraft(null);
      reload();
      ctx.refresh();
      ctx.toast(draft.trim() ? "已保存运营目标" : "已清空运营目标");
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };
  return <div className="op-stack">
    <section className="op-block card account-summary">
      {(a.profileBio || a.profileStatus === "pending" || a.profileStatus === "error") && <div className="account-profile-meta">
        <small>{a.profileStatus === "pending" ? "正在读取平台资料…" : a.profileStatus === "error" ? (a.profileError || "平台资料读取失败") : "平台简介"}</small>
        {a.profileBio && <span>{a.profileBio}</span>}
      </div>}
      {a.followers!=null && <div className="op-stats">
        <div><small>手机端粉丝</small><strong>{fans(a.followers)}</strong></div>
        {a.delta!=null && <div><small>较约 24 小时前</small><strong>{signed(a.delta)}</strong></div>}
        {week!=null && <div><small>近 7 天净增</small><strong>{signed(week ?? null)}</strong>
          {week != null && prev != null && <small>比上周 {signed(week - prev)}</small>}
        </div>}
        {samples>=2 && <div><small>近 7 天趋势</small><FollowerTrend data={a.trend}/></div>}
      </div>}
      <div className="account-collection">
        <small>{a.followers!=null ? [a.followersAt?"我在 "+when(a.followersAt)+" 更新了粉丝数":"",samples===1?"近 7 天已有 1 天记录，再记录一天就能看趋势。":""].filter(Boolean).join(" · ")
          : runId?"正在等待读取结果，完成后这里会自动更新。"
          : canRead ? "用手机读取粉丝数和最近 10 条笔记的互动数据。记录两天后就能看趋势。"
          : ctx.browser.data?.sites.some(s=>s.id===a.platform)?"可在浏览器管理中读取平台提供的创作者数据。":"账号已添加，可以先设置运营目标。"}</small>
        {runId ? <button className="plain" onClick={()=>ctx.go({page:"today",focus:"progress",task:{kind:"run",id:runId}})}>查看读取进度</button>
          : canRead && <button className="btn sm" disabled={reading} onClick={readStats}>{reading?"正在安排…":"用手机读取一次"}</button>}
        {!runId && recentRead?.status==="failed" && <button className="plain" onClick={()=>ctx.trace(recentRead.id)}>查看上次读取失败原因</button>}
      </div>
      <AccountAssistSummary ctx={ctx} a={a} detail={detail}/>
      <PublishZone a={a} ctx={ctx} key={a.id}/>
      <div className="account-goal" id="account-goal">
        <small>运营目标</small>
        {draft === null ? <>
          <span className="account-goal-text">{goal || "尚未设置"}</span>
          <FollowerGoal goal={goal} followers={a.followers}/>
          <button className="plain" onClick={() => setDraft(goal)}>{goal ? "修改目标" : "设置目标"}</button>
        </> : <div className="form account-goal-form">
          <textarea autoFocus aria-label="运营目标" rows={2} maxLength={500} disabled={busy} value={draft}
            placeholder="例如，半年内粉丝达到 1 万" onChange={e => setDraft(e.target.value)}/>
          {edit.changed && <small>{edit.conflict?"目标已在其他地方更新，请复制需要的修改，再取消以查看最新目标。":"未保存的目标会保留在本窗口。"}</small>}
          <div className="account-goal-actions">
            <button className="btn sm gh" disabled={busy} onClick={() => setDraft(null)}>取消</button>
            <button className="btn sm pri" disabled={busy || edit.conflict || draft.trim() === goal} onClick={saveGoal}>
              {draft.trim() ? "保存目标" : "清空目标"}
            </button>
          </div>
        </div>}
      </div>
      <div className="row2">
        <span className="sp"/>
        {ctx.installed.includes("ops") && <button className="plain" onClick={()=>ctx.go({page:"acct",id:a.id,tab:"jobs"})}>查看执行安排</button>}
        <button className="plain" onClick={() => ctx.go({ page: "space", id: "ops", tab: "accounts",sourceAccountId:a.id,focus:"compare-"+a.id })}>横向对比</button>
      </div>
    </section>
    <AccountInbox ctx={ctx} detail={detail}/>
    <AccountHistory detail={detail}/>
  </div>;
}

function AccountAssistSummary({ ctx, a, detail }: { ctx: Ctx; a: AccountView; detail: AccountDetail }) {
  const scheduled = detail.jobs.filter(j => j.schedule !== "manual");
  const active = scheduled.filter(j => j.enabled);
  const paused = scheduled.filter(j => !j.enabled);
  const recent = [...detail.runs].filter(r => r.endedAt).sort((x, y) => (y.endedAt ?? 0) - (x.endedAt ?? 0))[0];
  const capabilityNames = capabilities(a.platform).map(k => titles[k]).filter(Boolean);
  const trustCounts = active.reduce((counts, job) => {
    const key = job.trust === "auto" ? "auto" : job.trust === "sample" ? "sample" : "confirm";
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {} as Record<string, number>);
  const replyBoundary = a.replyTrust === "auto" ? "匹配规则的评论会自动发送"
    : a.replyTrust === "sample" ? "匹配后的评论会抽查，其余按规则处理"
    : a.replyTrust ? "评论逐条先交给你确认" : "评论处理方式还没有单独安排";
  const boundary = [
    trustCounts.auto ? `自动执行 ${trustCounts.auto} 项` : "",
    trustCounts.sample ? `抽查后执行 ${trustCounts.sample} 项` : "",
    trustCounts.confirm ? `每次先确认 ${trustCounts.confirm} 项` : "",
  ].filter(Boolean).join(" · ") || replyBoundary;
  const openChat = () => ctx.openChat({
    key: "account-scope:" + a.id,
    title: "了解 " + a.handle,
    accountId: a.id,
    evidence: [a.handle, a.goal ? "目标 " + a.goal : "", capabilityNames.length ? "可用能力 " + capabilityNames.join("、") : "", replyBoundary].filter(Boolean).join(" · "),
    prompt: "请说明这个账号目前 Loop 能帮我做什么、哪些事情需要我确认，以及当前安排会怎样影响它。",
  });
  const showGuide = scheduled.length === 0;
  const blocked = a.status === "bad" || a.status === "paused";
  const workText = blocked
    ? `${active.length || scheduled.length} 项安排受影响`
    : active.length
      ? active.slice(0, 3).map(j => skillTitle(j.skillId)).join("、") + (active.length > 3 ? ` 等 ${active.length} 项` : "")
      : paused.length ? `${paused.length} 项安排已暂停` : "还没有自动执行安排";
  const next = blocked ? undefined : active.map(j => j.nextAt).filter((x): x is number => x != null && x >= Date.now()).sort((x, y) => x - y)[0];
  return <div className={`account-assist ${blocked ? "is-blocked" : ""}`}>
    <div className="account-assist-head">
      <div className="account-assist-title"><small>当前协助</small><strong>{blocked ? "需要处理" : active.length ? "已开启" : paused.length ? "已暂停" : "未安排"}</strong></div>
      <button className="plain" onClick={openChat}>和 Loop 讨论</button>
    </div>
    <div className="account-assist-main">
      <div className="account-assist-conclusion">
        <span className="account-assist-dot" aria-hidden="true" />
        <div><b>{blocked ? "先检查账号，自动工作会停下" : active.length ? "日常正在按安排执行" : "还没有自动执行安排"}</b><small>{workText}</small></div>
      </div>
      <div className="account-assist-stats">
        <div><strong>{active.length}</strong><small>自动安排</small></div>
        <div><strong>{trustCounts.sample ?? 0}</strong><small>抽查后执行</small></div>
        <div><strong>{trustCounts.confirm ?? 0}</strong><small>每次先确认</small></div>
      </div>
    </div>
    <div className="account-assist-tags">
      {active.slice(0, 4).map(j => <span key={j.id}>{skillTitle(j.skillId)}</span>)}
      {!active.length && <span className="muted">{blocked ? "等待账号恢复" : paused.length ? "当前没有自动工作" : "等待你选择安排"}</span>}
      <span className="assist-boundary">{blocked ? "账号异常" : boundary}</span>
    </div>
    <div className="account-assist-foot">
      <span>{recent ? `最近 · ${skillTitle(recent.skillId)} · ${workStatus(recent)}` : "还没有执行记录"}</span>
      {next != null && <span>下一次 · {when(next)}</span>}
      <span className="sp" />
      <button className="plain" onClick={() => ctx.go({page:"acct",id:a.id,tab:"jobs"})}>调整安排</button>
    </div>
    {showGuide && <details className="account-scope" open>
      <summary><b>Loop 可以帮这个账号做什么</b><span>先看能力，再决定是否自动执行</span></summary>
      <div className="account-scope-body">
        <span>{capabilityNames.length ? `当前平台可安排：${capabilityNames.join("、")}。` : "当前平台暂时没有可安排的日常工作。"}</span>
        <span>登录、验证码和需要你判断的事情会停下来等你。</span>
        <button className="btn sm" onClick={openChat}>问问 Loop</button>
      </div>
    </details>}
  </div>;
}

type AccountHistoryItem = { at: number; kind: string; title: string; detail: string };

function AccountHistory({ detail }: { detail: AccountDetail }) {
  const [work, setWork] = useState<Work[] | null>(null);
  const load = () => {
    if (work !== null || !detail.account) return;
    cycle.history(detail.account.id).then(setWork).catch(() => setWork([]));
  };
  const items: AccountHistoryItem[] = [
    ...detail.runs.filter(r => r.endedAt).map(r => ({
      at: r.endedAt!, kind: "执行", title: skillTitle(r.skillId), detail: workStatus(r),
    })),
    ...(work ?? []).map(w => ({
      at: w.updatedAt, kind: "内容", title: w.title || w.topic || "未命名工作", detail: phase[w.state] || w.state,
    })),
  ].sort((a, b) => b.at - a.at);
  return <details className="card op-block account-history" onToggle={e => { if (e.currentTarget.open) load(); }}>
    <summary>关键记录 <small>{work === null ? "展开后读取" : `${items.length} 条`}</small></summary>
    {work === null ? <p className="dim">展开后读取这个账号的执行和内容记录。</p> : !items.length ? <p className="dim">暂时没有可展示的关键记录。</p> :
      <div className="account-history-list">{items.slice(0, 8).map((item, i) => <div className="account-history-item" key={item.kind + item.at + i}>
        <small>{item.kind} · {when(item.at)}</small><span>{item.title}</span><em>{item.detail}</em>
      </div>)}</div>}
  </details>;
}

function ContentTab({ ctx, d, reload,initial }: { ctx: Ctx; d: AccountDetail; reload: () => void;initial:string }) {
  const [title,setTitle]=useState(initial);
  const open=(title:string)=>{
    setTitle(title);
    requestAnimationFrame(()=>document.getElementById("experiments")?.scrollIntoView({block:"start"}));
  };
  useEffect(()=>{if(initial)requestAnimationFrame(()=>document.getElementById("experiments")?.scrollIntoView({block:"start"}));},[initial]);
  const a = d.account!;
  const linked=(id:string)=>ctx.today?.cycle?.work.some(w=>w.contentId===id);
  const drafts=d.contents.filter(c=>c.status==="draft"&&!linked(c.id)&&!reviews(ctx,a.id).some(x=>x.context?.content_id===c.id));
  const results=d.contents.filter(c=>["published","failed"].includes(c.status)&&!linked(c.id));
  const upcoming=d.contents.filter(c=>c.status==="scheduled"&&!linked(c.id));
  const discussed = d.snapshot?.posts.filter(p => p.title?.trim() && p.comments > 0)
    .sort((a,b) => b.comments - a.comments)[0];
  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">最近内容 · 比平时</h4>
        {discussed && <p>有人在聊《{discussed.title}》了，已有 {discussed.comments} 条评论。</p>}
        <div className="posts">
          <div className="p h"><span>标题</span><span>赞</span><span>藏</span><span>评</span><span>比平时</span></div>
          {(d.snapshot?.posts ?? []).map((p, i) => (
            <div key={i} className="p"><button className="plain" title="查看读数与试验结论" onClick={()=>p.title?open(p.title):ctx.openChat(postDiscussion(d,i))}>{p.title || "无标题"}</button><span className="mono">{p.likes ?? "—"}</span><span className="mono">{p.saves ?? "—"}</span><span className="mono">{p.comments ?? "—"}</span>
              <span className="mono">{d.vsUsual[i]?.ratio != null ? `×${d.vsUsual[i].ratio}` : "—"}</span></div>
          ))}
          {!d.snapshot && <div className="dim">还没读过数据</div>}
        </div>
        {d.snapshot && <div className="src">读于 {ago(d.snapshot.at)} · 比平时 = 这条的赞评藏 ÷ 其余笔记的中位数</div>}
      </div>
      <Experiments key={title} ctx={ctx} d={d} title={title} reload={reload}/>
      {drafts.map((c) => {
        return <div key={c.id} className="op-line card op-block">
          <span>{c.title || c.brief || "未完成的草稿"}</span><small>没有待确认文案</small>
          <span className="sp"/>
          <CopyDraft ctx={ctx} c={c}/>
        </div>;
      })}
      {upcoming.length>0&&<div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">其他排期 · {Intl.DateTimeFormat().resolvedOptions().timeZone}</h4>
        {upcoming.map((c) => (
          <div key={c.id} tabIndex={-1} data-row={c.id} id={"content-"+c.id} className="row2" style={{ padding: "6px 0" }}>
            <span className="mono">{when(c.plannedAt)}</span><span>{c.title}</span><span className="dim">{c.media.length} 张</span><span style={{ flex: 1 }} />
            <button className="btn sm gh" onClick={async () => { if (!confirm("取消「"+c.title+"」的排期并退回待审核？")) return; try { await loop.cancelPost(c.id); reload(); ctx.refresh(); } catch(err){ctx.toast(String(err),true)} }}>取消</button>
          </div>
        ))}
      </div>}
      {results.length>0 && <div className="card op-block">
        <h4 className="h4">发布记录</h4>
        {results.slice().reverse().map(c=><div key={c.id} tabIndex={-1} data-row={c.id} id={"content-"+c.id} className="op-line">
          {c.title || c.brief}<span className="sp"/><span className={c.status==="failed"?"down":"dim"}>{c.status==="failed"?"发布失败":"已提交，等待验证公开"}</span>
          <button className="plain" onClick={()=>ctx.pip(a.phoneId)}>查看手机</button>
        </div>)}
      </div>}
      <AccountWork id={a.id} ctx={ctx}/>
      <div className="card op-block account-distribute-entry">
        <b>内容需要创作或分发？</b><small>直接在对话里告诉 Loop。需要多平台预览、排序素材或安排时间时，再进入分发。</small>
        <button className="btn sm" onClick={()=>ctx.go({page:"space",id:"broadcast",sourceAccountId:a.id})}>打开分发</button>
      </div>
    </div>
  );
}

function AccountWork({ctx,id}:{ctx:Ctx;id:string}){
  const [archive,set]=useState<Work[]>([]);
  const list=(ctx.today?.cycle?.work||[]).filter(w=>w.accountId===id);
  const pending=reviews(ctx,id);
  const all=[...list,...archive.filter(w=>w.accountId===id&&!list.some(item=>item.id===w.id))].filter(w=>!pending.some(x=>x.id===w.draftId||x.id===w.id));
  const a=desktop(ctx);
  const recordStates = new Set(["reviewed", "failed", "declined", "alert", "closed"]);
  const current = all.filter(w=>!recordStates.has(w.state));
  const records = all.filter(w=>recordStates.has(w.state));
  const renderWork = (w: Work) => ["review","approved","waiting","idea"].includes(w.state)?
    <CycleCard w={w} actions={a} key={w.id}/>:
    <details className="cycle cy-plan" key={w.id}><summary>{phase[w.state]}　{w.title||w.topic}</summary><CycleCard w={w} actions={a}/></details>;
  return <>{current.map(renderWork)}
    {records.length > 0 && <details className="op-block card account-records"><summary>记录 · {records.length} 条</summary><div className="account-records-list">{records.map(renderWork)}</div></details>}
    <button className="plain" onClick={()=>cycle.history(id).then(items=>{set(items);ctx.toast("共 "+items.length+" 条运营记录")}).catch(e=>ctx.toast(String(e),true))}>查看全部创作和分发记录</button></>
}

function PersonaLinks({ a, accounts, onClose, onSaved }: {
  a: AccountView; accounts: AccountView[]; onClose: () => void; onSaved: () => void;
}) {
  // Freeze the original membership so a refresh cannot silently change the user's selection.
  const [source] = useState(() => ({ ...a }));
  const [rows] = useState(() => accounts.map(x => ({ ...x, linked: x.personaId === source.personaId })));
  const [selected, setSelected] = useState(() => rows.filter(x => x.linked).map(x => x.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changes = rows.filter(x => selected.includes(x.id) !== x.linked);
  const save = async () => {
    setBusy(true);
    try {
      await loop.changePersonaLinks(source.id, source.personaId, changes.map(x => [x.id, x.personaId]));
      onSaved();
    } catch (e) { setError(String(e)); setBusy(false); }
  };
  const cancel = () => { if (!busy) onClose(); };
  return <Sheet icon="account" title={"关联账号 · " + source.personaName} width={560} onClose={cancel}
    sub="勾选的账号共用这份人设。各账号的记忆和目标保持独立。"
    foot={<>
      <span className="nt">已选 {selected.length} 个账号</span><span className="sp"/>
      <button className="btn gh" disabled={busy} onClick={cancel}>取消</button>
      <button className="btn pri" disabled={busy || !changes.length || !selected.length} onClick={save}>{busy ? "保存中…" : "保存关联"}</button>
    </>}>
    {rows.map(x => {
      const checked = selected.includes(x.id);
      return <label className="persona-link" key={x.id}>
        <input type="checkbox" checked={checked} disabled={busy}
          onChange={() => setSelected(ids => checked ? ids.filter(id => id !== x.id) : [...ids, x.id])}/>
        <Avatar a={x}/>
        <span>{x.handle} · {platformName(x.platform)}{x.id === a.id && "（当前账号）"}</span>
        <small>{x.linked ? checked ? "已关联" : "将独立使用副本" : checked ? "将切换到「"+source.personaName+"」" : x.personaName}</small>
      </label>;
    })}
    <p className="dim">新勾选的账号会改用这份人设。取消勾选后，该账号保留当前人设的独立副本。</p>
    {!selected.length && <p className="dim">请至少保留一个账号使用这份人设。</p>}
    {error && <p className="down" role="alert"><UserError error={error} /></p>}
  </Sheet>;
}

function MemoryTab({ ctx, d, reload }: { ctx: Ctx; d: AccountDetail; reload: () => void }) {
  const a = d.account!;
  const accounts = ctx.today?.accounts ?? [];
  const linked = accounts.filter(x => a.personaId !== "dev" && x.personaId === a.personaId && x.id !== a.id);
  const [linking, setLinking] = useState(false);
  const [busy, setBusy] = useState(false);
  const persona=useEditBuffer("persona."+(a.personaId==="dev"?a.id:a.personaId),{
    name:a.personaId==="dev"?a.handle.replace(/^@/,""):d.persona?.name??"",
    voice:d.persona?.voice??"",rules:(d.persona?.rules??[]).join("；"),bio:d.persona?.bio??""
  });
  const {name,voice,rules,bio}=persona.value;
  const [add, setAdd] = useState("");
  const [kind, setKind] = useState("rule");
  const edited = persona.changed;
  const save = async () => {
    if(persona.conflict||busy)return;
    setBusy(true);
    try {
      const latest=await loop.account(a.id);
      if(latest.account?.personaId!==a.personaId||JSON.stringify(latest.persona)!==JSON.stringify(d.persona)){
        reload();ctx.refresh();throw Error("账号关联或人设已变化，未覆盖最新内容");
      }
      await loop.setPersona(a.id, name.trim(), voice, rules.split(/[;；]/).map((x:string) => x.trim()).filter(Boolean), bio);
      persona.discard();
      ctx.toast("已保存"); reload(); ctx.refresh();
    } catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };
  return (
    <div className="account-memory-grid">
      <div className="card account-persona-card">
        <div className="row2">
          <h3>人设</h3><span className="sp"/>
          {accounts.length > 1 && a.personaId !== "dev" && <button className="btn sm" disabled={busy || edited} title={edited ? "请先保存修改" : undefined} onClick={() => setLinking(true)}>关联其他账号</button>}
        </div>
        <p className="dim">{linked.length ? "与 " + linked.map(x => x.handle).join("、") + " 共用，修改人设会同步生效。" : a.personaId === "dev" ? "保存后可关联其他账号。" : "仅此账号使用。"}</p>
        {linking && <PersonaLinks a={a} accounts={accounts} onClose={() => setLinking(false)}
          onSaved={() => { setLinking(false); reload(); ctx.refresh(); ctx.toast("关联已更新"); }}/>}
        <div className="form">
          <label>名字<input disabled={busy} value={name} onChange={(e) => persona.change({...persona.value,name:e.target.value})} /></label>
          <label>一句话性格<input disabled={busy} value={voice} onChange={(e) => persona.change({...persona.value,voice:e.target.value})} placeholder="比如：记录孩子和生活的日常，语气温柔随和" /></label>
          <label>底线（用；分开）<input disabled={busy} value={rules} onChange={(e) => persona.change({...persona.value,rules:e.target.value})} placeholder="比如：不露脸；10 万粉前不接商单" /></label>
          <label>人物背景<textarea className="bio" disabled={busy} value={bio} onChange={(e) => persona.change({...persona.value,bio:e.target.value})} placeholder="职业、经历和日常生活。写文案、回评论时会参考。" /></label>
          {edited&&<div className="row2"><small>{persona.conflict?"人设已有新版本，请复制需要的修改后放弃旧稿，再核对。":"本窗口保留未保存的修改"}</small><button className="plain" disabled={busy} onClick={persona.discard}>放弃修改</button></div>}
          <div><button className="btn pri" disabled={busy || persona.conflict || !name.trim() || !edited} onClick={save}>{busy ? "保存中…" : "保存"}</button></div>
        </div>
      </div>
      <div className="card mem account-memory-card">
        <div className="row2"><h3>账号记忆</h3><span className="sp"/><button className="btn sm gh" onClick={()=>ctx.openMemory(a.id,undefined,true)}>管理记忆</button><button className="btn sm" onClick={()=>ctx.openMemory(a.id)}>业务资料</button></div>
        <p className="dim">仅用于 {a.handle}，不会随人设共享。</p>
        {d.memories.map((m) => (
          <div key={m.id} className="m">
            <span className="tag">{KIND[m.kind] ?? m.kind} · {SRC[m.source] ?? m.source}</span>
            <span style={{ fontSize: "var(--text-sm)" }}>{m.text}</span>
            <button className="btn sm gh" onClick={async () => { if(!confirm("删除这条记忆？")) return; await loop.deleteMemory(m.id); reload(); }}>删除</button>
          </div>
        ))}
        {d.memories.length === 0 && <div className="dim">还没有。确认或改回复、在操作轨迹里标「这一步不对」都会让它记住。</div>}
        <div className="row2" style={{ marginTop: 10 }}>
          <Dropdown size="sm" value={kind} onChange={setKind} items={[{ value: "rule", label: "规矩" }, { value: "audience", label: "观众" }, { value: "lesson", label: "教训" }]} />
          <input style={{ flex: 1 }} value={add} onChange={(e) => setAdd(e.target.value)} placeholder="告诉它一件事" />
          <button className="btn sm" disabled={!add.trim()} onClick={async () => { await loop.addMemory(a.id, kind, add.trim()); setAdd(""); reload(); }}>记下</button>
        </div>
      </div>
    </div>
  );
}
