import { platformBadge, platformName } from "../ui/Platform";
import { useEffect, useRef, useState } from "react";
import { AccountView, AskView, ago, DraftView, fans, loop, signed, skillTitle, STATUS, TodayView } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "../ui/Screen";
import { Sheet } from "../ui/Sheet";

const HUMAN = ["verify", "pay", "face", "login"];

/**
 * The phone picture on a 需要你 card: the phone as it is now, the same live picture as the dock's (refreshed every 3 s),
 * click to open the phone window. The picture saved when Loop asked is not the card's face: a cloud phone's saved
 * screenshot comes out black, and the card may be read long after it was taken. It stays reachable (`AskShot`).
 */
function AskThumb({ ctx, phoneId, serial }: { ctx: Ctx; phoneId: string | null; serial: string | null }) {
  return <div className={`thumb ${phoneId ? "need" : ""}`} onClick={() => phoneId && ctx.pip(phoneId)}>{serial && <Screen serial={serial} thumb={3000} />}</div>;
}

/** 「当时的画面」: what the phone showed when the task asked, kept with the ask (`payload.shot`). */
function AskShot({ ask }: { ask: AskView }) {
  const path: string | undefined = ask.payload?.shot;
  const [src, setSrc] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    loop.stepShot(path).then((s) => alive && setSrc(s)).catch(() => alive && setSrc(null));
    return () => { alive = false; };
  }, [path]);
  if (!path || !src) return null;
  return (
    <>
      <button className="btn gh" onClick={() => setBig(true)}>当时的画面</button>
      {big && (
        <Sheet icon="▯" title="当时手机上的画面" sub={`${ago(ask.payload.shotAt ?? ask.createdAt)} · ${ask.title}`} width={420} onClose={() => setBig(false)}>
          <img className="ask-shot" src={src} alt="当时手机上的画面" />
        </Sheet>
      )}
    </>
  );
}

/** 今天 (UI_SPEC §6): one sentence, 需要你 (left), accounts (right), 刚刚处理完. */
export function Today({ ctx, data }: { ctx: Ctx; data: TodayView | null }) {
  if (!data) return <div className="page dim">…</div>;
  const replies = data.drafts.filter((d) => d.kind === "reply");
  const captions = data.drafts.filter((d) => d.kind === "caption");
  const phoneOf = (id: string | null) => ctx.phones.find((p) => p.id === id);
  const empty = data.asks.length === 0 && data.drafts.length === 0;
  return (
    <div className="page">
      <p className="lead">{data.sentence}</p>
      <div className="today">
        <section className="needs">
          <h4 className="h4">需要你</h4>
          {empty && <div className="card empty-state">都处理好了</div>}
          {data.asks.map((a) => {
            const p = phoneOf(a.phoneId);
            const human = HUMAN.includes(a.kind);
            return (
              <div key={a.id} className={`card ask ${human ? "human" : ""}`}>
                <AskThumb ctx={ctx} phoneId={p?.id ?? null} serial={p?.serial ?? null} />
                <div>
                  <div className="from"><span className="pd or" />{p ? `手机 ${p.name}` : ""}{a.handle ? ` · ${a.handle}` : ""}</div>
                  <div className="ti">{a.title}</div>
                  {a.body && <div className="one">{a.body}</div>}
                  <div className="acts">
                    {a.payload?.shot && <AskShot ask={a} />}
                    {human && p && <button className="btn or" onClick={async () => { await loop.takeover(p.id, true); ctx.pip(p.id); ctx.refresh(); }}>{a.kind === "pay" ? "我来付款" : a.kind === "login" ? "去登录" : "去输入"}</button>}
                    {!human && a.kind === "suggest" && a.payload?.memoryId && (
                      <>
                        <button className="btn pri" onClick={async () => { try { await loop.memoryConfirm(a.payload.memoryId); ctx.toast(a.payload.proposal ? "改好了" : "记住了"); } catch (e) { ctx.toast(String(e), true); } ctx.refresh(); }}>{a.payload.proposal ? (a.payload.proposal.op === "retire" ? "对，不用了" : "好，改") : "对，记住"}</button>
                        <button className="btn gh" onClick={async () => { try { await loop.memoryReject(a.payload.memoryId); } catch (e) { ctx.toast(String(e), true); } ctx.refresh(); }}>{a.payload.proposal ? "保持原样" : "不对"}</button>
                      </>
                    )}
                    {!human && a.kind === "suggest" && a.payload?.job_id && (
                      <button className="btn pri" onClick={async () => { await loop.setTrust(a.payload.job_id, a.payload.to); await loop.closeAsk(a.id, true); ctx.toast("已改成抽查 20%"); ctx.refresh(); }}>好，改成抽查</button>
                    )}
                    {!human && a.kind !== "suggest" && <button className="btn pri" onClick={async () => { await loop.closeAsk(a.id, true); ctx.refresh(); }}>知道了</button>}
                    {!human && !a.payload?.memoryId && <button className="btn gh" onClick={() => ctx.go({ page: "chat" })}>聊聊再定</button>}
                    {!a.payload?.memoryId && <button className="btn gh" onClick={async () => { await loop.closeAsk(a.id, false); ctx.refresh(); }}>不要了</button>}
                  </div>
                </div>
              </div>
            );
          })}
          {replies.length > 0 && <ConfirmStream ctx={ctx} drafts={replies} />}
          {captions.map((d) => (
            <div key={d.id} className="card ask">
              <div className="thumb" />
              <div>
                <div className="from"><span className="pd" style={{ background: "var(--amber)" }} />{d.handle} · 发一条</div>
                <div className="ti">{d.context?.title ?? "文案等你确认"}</div>
                <div className="one">{d.text.slice(0, 60)}…</div>
                <div className="acts"><button className="btn pri" onClick={() => ctx.go({ page: "acct", id: d.accountId, tab: "content" })}>去确认</button></div>
              </div>
            </div>
          ))}
        </section>
        <section>
          <h4 className="h4">账号</h4>
          <AccountList ctx={ctx} accounts={data.accounts} />
          <div className="src">数据每天 07:30、19:30 更新</div>
        </section>
      </div>
      {data.recent.length > 0 && (
        <div className="recent">
          刚刚处理完：
          {data.recent.map((r) => (
            <span key={r.id} style={{ cursor: "pointer" }} onClick={() => ctx.trace(r.id)}>
              <b>{skillTitle(r.skillId)}</b> {r.handle ?? ""} · {ago(r.endedAt ?? r.startedAt ?? Date.now())}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** 确认流 (UI_SPEC §5.5): one card, one row per draft, Enter sends and moves on. */
function ConfirmStream({ ctx, drafts }: { ctx: Ctx; drafts: DraftView[] }) {
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [cur, setCur] = useState(0);
  const refs = useRef<(HTMLTextAreaElement | null)[]>([]);
  useEffect(() => {
    setTexts(Object.fromEntries(drafts.map((d) => [d.id, texts[d.id] ?? d.text])));
    if (cur >= drafts.length) setCur(Math.max(0, drafts.length - 1));
  }, [drafts.map((d) => d.id).join()]);
  useEffect(() => refs.current[cur]?.focus(), [cur, drafts.length]);
  const send = async (i: number) => {
    const d = drafts[i];
    try {
      const text = texts[d.id];
      await loop.sendDraft(d.id, text !== d.text ? text : undefined);
      ctx.toast(`已排进发送 · ${d.context?.comment?.user ?? ""}`);
      ctx.refresh();
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  const drop = async (i: number) => {
    const reason = prompt("为什么不发？写一句会变成这个号的规矩（可以不写）") ?? undefined;
    await loop.dropDraft(drafts[i].id, reason || undefined);
    ctx.refresh();
  };
  return (
    <div className="card confirm" style={{ padding: "12px 16px" }}>
      <div className="row2" style={{ marginBottom: 6 }}>
        <span className="pd" style={{ background: "var(--amber)" }} />
        <b className="h3">{drafts.length} 条回复等你确认</b>
        <span className="dim" style={{ fontSize: 12 }}>回车发送，可以直接改字</span>
      </div>
      {drafts.map((d, i) => (
        <div key={d.id} className={`row ${i === cur ? "cur" : ""}`} onClick={() => setCur(i)}>
          <div className="who">{d.handle}<br />「{d.context?.comment?.user}」</div>
          <div>
            <div className="orig">{d.context?.comment?.text}</div>
            <textarea
              ref={(el) => { refs.current[i] = el; }}
              value={texts[d.id] ?? d.text}
              onChange={(e) => setTexts({ ...texts, [d.id]: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send(i);
                }
              }}
            />
          </div>
          <div className="row2">
            <button className="btn sm pri" onClick={() => send(i)}>发送</button>
            <button className="btn sm gh" onClick={() => drop(i)}>不发</button>
          </div>
        </div>
      ))}
    </div>
  );
}

export function Spark({ data }: { data: (number | null)[] }) {
  const v = data.filter((x): x is number => x != null);
  if (v.length < 2) return <svg width="64" height="22" />;
  const min = Math.min(...v), max = Math.max(...v), span = max - min || 1;
  const pts = data.map((x, i) => (x == null ? null : `${(i / (data.length - 1)) * 62 + 1},${21 - ((x - min) / span) * 20}`)).filter(Boolean).join(" ");
  const up = v[v.length - 1] >= v[0];
  return <svg width="64" height="22"><polyline points={pts} fill="none" stroke={up ? "var(--mint)" : "var(--amber)"} strokeWidth="1.4" /></svg>;
}

export function AccountList({ ctx, accounts }: { ctx: Ctx; accounts: AccountView[] }) {
  const loud = accounts.filter((a) => a.status === "hot" || a.status === "bad" || a.status === "paused" || a.needsYou > 0);
  const calm = accounts.filter((a) => !loud.includes(a));
  const row = (a: AccountView, quiet: boolean) => (
    <div key={a.id} className={`acct ${quiet ? "calm" : ""}`} onClick={() => ctx.go({ page: "acct", id: a.id })}>
      <span className={`pd ${a.status === "hot" || a.needsYou ? "or" : a.status === "bad" || a.status === "paused" ? "bad" : a.status === "new" ? "rest" : "ok"}`} />
      <div className="ava">{a.personaName.slice(0, 1) || "号"}<span className="pf">{platformBadge(a.platform)}</span></div>
      <div style={{ minWidth: 0 }}>
        <div className="nm">{a.handle}</div>
        <div className="sub">{a.statusNote || a.personaName}</div>
      </div>
      <div className="num">{fans(a.followers)}<div className={`delta ${a.delta && a.delta > 0 ? "up" : a.delta && a.delta < 0 ? "down" : "dim"}`}>{signed(a.delta)}</div></div>
      <Spark data={a.trend} />
      <div style={{ textAlign: "right" }}>
        {a.status !== "ok" ? <span className={`st ${a.status}`}>{a.status === "hot" ? STATUS.hot : a.status === "new" ? (a.platform === "xhs" ? STATUS.new : platformName(a.platform)) : (a.statusNote.split("：")[0].slice(0, 8) || STATUS[a.status] || a.status)}</span>
          : a.needsYou ? <span className="st need">{a.needsYou} 条等你</span>
          : <span className="dim" style={{ fontSize: 11 }}>{a.replyTrust === "auto" ? "放心交给它" : a.replyTrust === "sample" ? "抽查 20%" : "先给我看"}</span>}
      </div>
    </div>
  );
  return (
    <div className="card accts">
      {loud.map((a) => row(a, false))}
      {loud.length > 0 && calm.length > 0 && <div className="div" />}
      {calm.map((a) => row(a, true))}
      {accounts.length === 0 && <div className="empty-state">还没有账号</div>}
    </div>
  );
}
