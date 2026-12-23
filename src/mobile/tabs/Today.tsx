import { useCallback, useEffect, useState, useRef } from "react";
import { participation, workStatus } from "../../loop/operations";
import { CycleCard, Follow, type Actions } from "../../loop/ui/CycleCard";
import { discussion } from "../../loop/cycle";
import { discuss } from "../../loop/pages/chatStore";
import { Live } from "../LiveScreen";
import { ago, fans, loop, signed, STATUS, skillTitle, type TodayView } from "../../loop/api";
import type { MCtx } from "../MobileApp";
import { words } from "../Toast";

/** 今天: one sentence, what needs you, drafts waiting for a yes, the accounts. */
export function Today({ ctx }: { ctx: MCtx }) {
  const [d, setD] = useState<TodayView | null>(null);
  const [watch, setWatch] = useState<string>();
  const [edits, setEdits] = useState<Record<string,string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const version=useRef(0);
  const load = useCallback(() => {
    const request=++version.current;
    loop.today().then(data=>{if(request===version.current)setD(data)}).catch((e)=>{if(request===version.current)ctx.toast(words(e),true)});
  }, [ctx]);
  useEffect(() => { load(); }, [ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return <div className="m-center dim">…</div>;

  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try { await fn(); if (done) ctx.toast(done); load(); } catch (e) { ctx.toast(words(e), true); } finally { setBusy(null); }
  };
  const count = participation(d).total;
  const actions:Actions={publishZone:w=>d.accounts.find(a=>a.id===w.accountId)?.publishZone,devices:Object.fromEntries((d.cycle?.devices||[]).map(p=>[p.id,p.name])),ops:d.cycle?.monitor,disabled:ctx.offline,toast:ctx.toast,refresh:load,phone:w=>setWatch(w.phoneId),talk:w=>{discuss(discussion(w));ctx.pick("chats")}};
  const card=(id:string)=>{
    const w=d.cycle?.work.find(w=>w.id===id||w.draftId===id);
    return w?<CycleCard key={w.id} w={w} actions={actions}/>:null;
  };
  return (
    <div className="m-page">
      {watch && <Live phoneId={watch} name="人工操作手机" control onClose={() => {setWatch(undefined); ctx.toast("已关闭画面，完成后请在手机页交还 Loop");}}/>}
      <p className="m-lead">{d.sentence}</p>
      <h3 className="m-h">需要你参与 · {count}</h3>
      {!count && <div className="m-card dim">都处理好了</div>}
      {d.asks.map((a) => card(a.id)??(
        <div key={a.id} className="m-card">
          <div className="m-from">{a.handle ?? ""}</div>
          <div className="m-title">{a.title}</div>
          {a.body && <div className="m-body">{a.body}</div>}
          {a.phoneId && ["verify","login","face","pay"].includes(a.kind) ?
            <button className="m-btn pri" disabled={ctx.offline || !!busy} onClick={() => act(a.id, async () => {
              await loop.takeover(a.phoneId!, true); setWatch(a.phoneId!);
            })}>人工操作手机</button>
            : <div className="m-note dim">请在电脑「今天」处理此项</div>}
        </div>
      ))}
      {d.drafts.map((x) => card(x.id)??(
        <div key={x.id} className="m-card">
          <div className="m-from">{x.handle} · {x.kind === "caption" ? "待发布" : "回复草稿"}</div>
          {x.kind === "reply" ? <>
            <div className="m-body">{x.context?.comment?.user} · {x.context?.comment?.text || "暂无原评论"}</div>
            <textarea aria-label="修改回复" style={{width:"100%",font:"inherit"}} value={edits[x.id] ?? x.text} onChange={e=>setEdits({...edits,[x.id]:e.target.value})}/>
          </> : <div className="m-body strong">{x.text}</div>}
          <div className="m-acts">
            {x.kind === "reply"
              ? <button className="m-btn pri" disabled={ctx.offline || !!busy || !(edits[x.id] ?? x.text).trim()} onClick={() => act(x.id, () => loop.sendDraft(x.id, edits[x.id]), "已排队，等待发送")}>发送</button>
              : <span className="dim m-note">发布要在电脑上确认素材和时间</span>}
            {x.kind === "reply" && <button className="m-btn" disabled={ctx.offline || !!busy} onClick={() => { if (confirm("确定不回复这条评论？")) void act(x.id, () => loop.dropDraft(x.id), "已丢弃"); }}>不回复</button>}
          </div>
        </div>
      ))}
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
