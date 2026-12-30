import {replyVersion as revision} from "../../loop/operations";
import { useCallback, useEffect, useState, useRef } from "react";
import { useEditBuffer, clearMissingEdits } from "../../loop/useEditBuffer";
import type { DraftView, PhoneView, TakeoverHolder } from "../../loop/api";
import { participation, workStatus } from "../../loop/operations";
import { CycleCard, Follow, type Actions } from "../../loop/ui/CycleCard";
import { discussion } from "../../loop/cycle";
import { phoneDecision } from "../../loop/phoneDecision";
import { decide, discuss } from "../../loop/pages/chatStore";
import { Live } from "../LiveScreen";
import { ago, fans, loop, signed, STATUS, skillTitle, type TodayView } from "../../loop/api";
import type { MCtx } from "../MobileApp";
import { words } from "../Toast";

/** 今天: one sentence, what needs you, drafts waiting for a yes, the accounts. */
export function Today({ ctx }: { ctx: MCtx }) {
  const [d, setD] = useState<TodayView | null>(null);
  const [filter,filterBy]=useState<"全部"|"手机可办"|"需电脑">("全部");
  const [watch, setWatch] = useState<string>();
  const [phones,setPhones]=useState<PhoneView[]>([]);
  const [holders,setHolders]=useState<TakeoverHolder[]>([]);
  const [synced,sync]=useState(false);
  const prefix="reply."+ctx.selfId+".";
  const [busy, setBusy] = useState<string | null>(null);
  const version=useRef(0);
  const load = useCallback(() => {
    const request=++version.current;
    Promise.all([loop.phones(),loop.takeoverHolders()]).then(([p,h])=>{
      if(request===version.current){setPhones(p);setHolders(h);sync(true)}
    }).catch(()=>{if(request===version.current)sync(false)});
    loop.today().then(data=>{
      if(request!==version.current)return;
      setD(data);
      if(clearMissingEdits(prefix,data.drafts.map(x=>x.id)))ctx.toast("原回复已处理或移除，未发送旧稿");
    }).catch((e)=>{if(request===version.current)ctx.toast(words(e),true)});
  }, [ctx]);
  useEffect(() => { load(); }, [ctx.tick,ctx.offline]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return <div className="m-center dim">…</div>;

  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try { await fn(); if (done) ctx.toast(done); load(); } catch (e) { ctx.toast(words(e), true); load(); } finally { setBusy(null); }
  };
  const mine=(id:string)=>holders.some(h=>h.phoneId===id&&h.client.id===ctx.selfId);
  const name=(id:string)=>phones.find(p=>p.id===id)?.name??id;
  const waiting=ctx.offline||!synced;
  const release=(id:string)=>mine(id)&&<button className="m-btn" disabled={waiting||!!busy} onClick={()=>act(id,async()=>{
    const current=await loop.takeoverHolders();
    if(!current.some(h=>h.phoneId===id&&h.client.id===ctx.selfId))throw Error("接管者已变化，请核对");
    await loop.takeover(id,false);
    if(watch===id)setWatch(undefined);
  },"已交还 "+name(id))}>{waiting?"等待同步":"交还这部手机"}</button>;
  const count = participation(d).total;
  const linked=(id:string)=>d.cycle?.work.find(w=>w.id===id||w.draftId===id);
  const desktopOnly=new Set([
    ...d.asks.filter(a=>!linked(a.id)&&!(a.phoneId&&["verify","login","face","pay"].includes(a.kind))
      &&!(a.kind==="decide"&&a.payload?.failurePause)&&!phoneDecision(a)).map(a=>a.id),
    ...d.drafts.filter(x=>!linked(x.id)&&(x.kind!=="reply"||x.context?.needsSource)).map(x=>x.id)
  ]);
  const visible=(id:string)=>filter==="全部"||desktopOnly.has(id)===(filter==="需电脑");
  const handoff=(id:string)=>{
    const marked=d.desktopBookmarks?.includes(id);
    return <button className="m-btn" disabled={ctx.offline||!!busy} aria-pressed={!!marked}
      onClick={()=>act(id,()=>loop.desktopBookmark(id,!marked),marked?"已取消标记，原待办保留":"电脑「今天」可继续处理")}>
      {marked?"已留给电脑 · 取消":"留到电脑处理"}
    </button>;
  };
  const actions:Actions={publishZone:w=>d.accounts.find(a=>a.id===w.accountId)?.publishZone,devices:Object.fromEntries((d.cycle?.devices||[]).map(p=>[p.id,p.name])),ops:d.cycle?.monitor,disabled:ctx.offline,toast:ctx.toast,refresh:load,phone:w=>setWatch(w.phoneId),talk:w=>{discuss(discussion(w));ctx.pick("chats")}};
  const card=(id:string)=>{
    const w=linked(id);
    return w?<CycleCard key={w.id} w={w} actions={actions}/>:null;
  };
  return (
    <div className="m-page">
      {watch && <Live phoneId={watch} name={name(watch)} control={!waiting&&mine(watch)} release={release(watch)} onClose={() => {setWatch(undefined);if(mine(watch))ctx.toast("画面已关闭，你仍在接管 "+name(watch));}}/>}
      {holders.filter(h=>mine(h.phoneId)).map(h=><div className="m-card" key={h.phoneId}>
        {name(h.phoneId)} · {waiting?"接管状态等待同步":"你在接管"} <button className="m-btn" onClick={()=>setWatch(h.phoneId)}>查看画面</button>{release(h.phoneId)}
      </div>)}
      <p className="m-lead">{d.sentence}</p>
      <h3 className="m-h">需要你参与 · {count}<small>　账号待办</small></h3>
      {!count && <div className="m-card dim">都处理好了</div>}
      {!!count&&<nav className="m-triage" aria-label="按处理设备筛选">
        {(["全部","手机可办","需电脑"] as const).map((label,i)=><button key={label} aria-pressed={filter===label}
          className="m-btn" onClick={()=>filterBy(label)}>{label} {[count,count-desktopOnly.size,desktopOnly.size][i]}</button>)}
      </nav>}
      {!!count&&![...d.asks,...d.drafts].some(a=>visible(a.id))&&<p className="m-note" role="status">这组没有待办了，可以切回全部。</p>}
      {d.asks.filter(a=>visible(a.id)).map((a) => {
        const body=a.body??"";
        const verifiedFromBody=body.match(/当前账号为「([^」]+)」|显示昵称\s*「([^」]+)」/);
        const verifiedHandle=typeof a.payload?.verifiedHandle === "string" ? a.payload.verifiedHandle.trim() : (verifiedFromBody?.[1] ?? verifiedFromBody?.[2] ?? "").trim();
        const identityMismatch=a.payload?.issue === "identity_mismatch" || body.includes("身份不符") || body.includes("身份不一致") || body.includes("不一致");
        const decision=phoneDecision(a);
        const current=a.accountId ? d.accounts.find(x=>x.id===a.accountId) : undefined;
        const skip=()=>act(a.id,()=>loop.closeAsk(a.id,false),"已跳过这次核对");
        const update=()=>{
          if(!current || !verifiedHandle || verifiedHandle===current.handle || !confirm(`把账号名更新为「${verifiedHandle}」？`))return;
          void act(a.id,async()=>{await loop.renameAccount(current.id,verifiedHandle);await loop.closeAsk(a.id,false)},`已更新账号名 · ${verifiedHandle}`);
        };
        return card(a.id)??(
        <div key={a.id} className="m-card">
          <div className="m-from">{a.handle ?? ""}</div>
          <div className="m-title">{a.title}</div>
          {a.body && <div className="m-body">{a.body}</div>}
          {a.phoneId && ["verify","login","face","pay"].includes(a.kind) ? <>
            {identityMismatch && current && verifiedHandle && verifiedHandle!==current.handle && <div className="m-acts"><button className="m-btn pri" disabled={ctx.offline||!!busy} onClick={update}>更新账号名为「{verifiedHandle}」</button></div>}
            {mine(a.phoneId)?release(a.phoneId):<button className="m-btn pri" disabled={waiting || !!busy || holders.some(h=>h.phoneId===a.phoneId)} onClick={() => act(a.id, async () => {
              await loop.takeover(a.phoneId!, true); setWatch(a.phoneId!);
            })}>人工操作手机</button>}
          </>
            : a.kind==="decide" && a.payload?.failurePause && !phoneDecision(a) ? <>
              <div className="m-note dim">跳过只关闭提醒，可在电脑的账号页恢复。</div>
              <button className="m-btn" disabled={ctx.offline||!!busy}
                onClick={()=>act(a.id,()=>loop.closeAsk(a.id,false),"已跳过提醒")}>跳过</button>
            </>
            : !phoneDecision(a) && <div className="m-note dim">需在电脑核对，标记后可从「今天」直接打开。<div className="m-acts">{handoff(a.id)}</div></div>}
          {decision && <div className="m-acts">
            {a.payload.options.map((label:string)=><button key={label} className="m-btn" disabled={ctx.offline || !!busy}
              onClick={()=>act(a.id,async()=>{const r=await decide(a.id,a.payload.threadId,label);ctx.toast(r.text)})}>{label}</button>)}
            <button className="m-btn" disabled={ctx.offline || !!busy} onClick={()=>{discuss(decision);ctx.pick("chats")}}>讨论</button>
          </div>}
          {!decision && !(a.kind==="decide" && a.payload?.failurePause) && <div className="m-acts"><button className="m-btn" disabled={ctx.offline||!!busy} onClick={skip}>跳过这次</button></div>}
        </div>
      )})}
      {d.drafts.filter(x=>visible(x.id)).map(x=>card(x.id)??(x.kind==="reply"
        ? <Reply key={x.id} handoff={x.context?.needsSource?handoff(x.id):null} ctx={ctx} x={x} prefix={prefix} load={load}/>
        : <div key={x.id} className="m-card"><div className="m-from">{x.handle} · 待发布</div><div className="m-body strong">{x.text}</div><span className="dim m-note">发布要在电脑上确认素材和时间</span><div className="m-acts">{handoff(x.id)}</div></div>))}
      <Follow data={d} actions={actions}/>
      <h3 className="m-h">账号</h3>
      {d.accounts.map((a) => (
        <div key={a.id} className="m-card m-row">
          <div><div className="m-title">{a.handle}</div><div className="m-note dim">{a.statusNote || STATUS[a.status] || a.status}</div></div>
          <div className="m-num"><div>{fans(a.followers)}</div><div className={`m-note ${a.delta && a.delta < 0 ? "dn" : "up"}`}>{signed(a.delta)}</div></div>
        </div>
      ))}
      {d.recent.length > 0 && <>
        <h3 className="m-h">刚刚处理完</h3>
        {d.recent.map((r) => <div key={r.id} className="m-note dim m-line">{r.handle ?? ""} · {skillTitle(r.skillId)} · {d.cycle?.work.some(w=>w.runId===r.id&&w.verification)?"已核实公开":workStatus(r)} · {ago(r.endedAt ?? r.startedAt ?? Date.now())}</div>)}
      </>}
    </div>
  );
}


function Reply({ctx,x,prefix,load,handoff}:{handoff:React.ReactNode;ctx:MCtx;x:DraftView;prefix:string;load:()=>void}){
  const edit=useEditBuffer(prefix+x.id,x.text,revision(x));
  const [busy,setBusy]=useState(false);
  const restored=useRef(edit.changed);
  const disabled=ctx.offline||busy||edit.conflict;
  const submit=async(send:boolean)=>{
    if(disabled||(!send&&!confirm("确定不回复这条评论？")))return;
    setBusy(true);
    try{
      const latest=(await loop.today()).drafts.find(d=>d.id===x.id);
      if(!latest||revision(latest)!==revision(x))throw Error("原回复已处理或变更，请核对最新状态");
      if(send)await loop.sendDraft(x,edit.value);
      else await loop.dropDraft(x);
      edit.discard();ctx.toast(send?x.handle+" · 已排队，等待发送"+(edit.value!==x.text?" · 修改已记入本账号回复示例":""):"已丢弃");
    }catch(e){ctx.toast(words(e),true);setBusy(false)}
    finally{load()}
  };
  return <div className="m-card">
    <div className="m-from">{x.handle} · 回复草稿</div>
    <div className="m-body">{x.context?.comment?.user} · {x.context?.comment?.text || "暂无原评论"}</div>
    {edit.changed && <div className="m-note">{edit.conflict?"原稿已变化，请核对最新回复 · "+x.text:restored.current?"已恢复未发送修改":"未发送的修改会保留在本窗口"} <button className="m-btn" disabled={busy} onClick={edit.discard}>使用最新原稿</button></div>}
    {x.context?.needsSource&&<div className="m-note warn">请先在电脑巡检，核对原评论后再发送。{handoff}</div>}
    <textarea aria-label="修改回复" style={{width:"100%",font:"inherit"}} disabled={busy} readOnly={edit.conflict} value={edit.value} onChange={e=>edit.change(e.target.value)}/>
    <div className="m-acts"><button className="m-btn pri" disabled={disabled||!!x.context?.needsSource||!edit.value.trim()} onClick={()=>submit(true)}>发送</button>
      <button className="m-btn" disabled={disabled} onClick={()=>submit(false)}>不回复</button></div>
  </div>;
}
