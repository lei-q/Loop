import { useCallback, useEffect, useState } from "react";
import { ago, fans, loop, signed, STATUS, type TodayView } from "../../loop/api";
import type { MCtx } from "../MobileApp";
import { words } from "../Toast";

/** 今天: one sentence, what needs you, drafts waiting for a yes, the accounts. */
export function Today({ ctx }: { ctx: MCtx }) {
  const [d, setD] = useState<TodayView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => { loop.today().then(setD).catch((e) => ctx.toast(words(e), true)); }, [ctx]);
  useEffect(() => { load(); }, [ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return <div className="m-center dim">…</div>;

  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try { await fn(); if (done) ctx.toast(done); load(); } catch (e) { ctx.toast(words(e), true); } finally { setBusy(null); }
  };
  const nothing = d.asks.length === 0 && d.drafts.length === 0;
  return (
    <div className="m-page">
      <p className="m-lead">{d.sentence}</p>
      <h3 className="m-h">需要你</h3>
      {nothing && <div className="m-card dim">都处理好了</div>}
      {d.asks.map((a) => (
        <div key={a.id} className="m-card">
          <div className="m-from">{a.handle ?? ""}</div>
          <div className="m-title">{a.title}</div>
          {a.body && <div className="m-body">{a.body}</div>}
          <div className="m-acts"><button className="m-btn" disabled={ctx.offline || busy === a.id} onClick={() => act(a.id, () => loop.closeAsk(a.id, true))}>知道了</button></div>
        </div>
      ))}
      {d.drafts.map((x) => (
        <div key={x.id} className="m-card">
          <div className="m-from">{x.handle} · {x.kind === "caption" ? "待发布" : "回复草稿"}</div>
          <div className="m-body strong">{x.text}</div>
          <div className="m-acts">
            {x.kind === "reply"
              ? <button className="m-btn pri" disabled={ctx.offline || busy === x.id} onClick={() => act(x.id, () => loop.sendDraft(x.id), "已发送")}>发送</button>
              : <span className="dim m-note">发布要在电脑上确认素材和时间</span>}
            <button className="m-btn" disabled={ctx.offline || busy === x.id} onClick={() => act(x.id, () => loop.dropDraft(x.id), "已丢弃")}>丢弃</button>
          </div>
        </div>
      ))}
      <h3 className="m-h">账号</h3>
      {d.accounts.map((a) => (
        <div key={a.id} className="m-card m-row">
          <div><div className="m-title">{a.handle}</div><div className="m-note dim">{a.statusNote || STATUS[a.status] || a.status}</div></div>
          <div className="m-num"><div>{fans(a.followers)}</div><div className={`m-note ${a.delta && a.delta < 0 ? "dn" : "up"}`}>{signed(a.delta)}</div></div>
        </div>
      ))}
      {d.recent.length > 0 && <>
        <h3 className="m-h">刚刚处理完</h3>
        {d.recent.map((r) => <div key={r.id} className="m-note dim m-line">{r.handle ?? ""} · {ago(r.endedAt ?? r.startedAt ?? Date.now())}</div>)}
      </>}
    </div>
  );
}
