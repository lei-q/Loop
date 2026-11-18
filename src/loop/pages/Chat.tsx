import { useEffect, useRef, useState } from "react";
import { ago, ChatAction, fans, hhmm, loop, MessageView, schedText, signed, skillTitle, STATUS, ThreadView, TodayView } from "../api";
import type { Ctx } from "../LoopApp";
import { Logo } from "../ui/Logo";
import { ask, clearError, pendingIn, reload, select, setChatVisible, setDraft, TODAY, useChat } from "./chatStore";

/**
 * 对话 (prototype `#v-chat`): threads on the left (「今日」pinned, then your topics), the
 * conversation in the middle, and what Loop knows right now on the right (各个号此刻 · 接下来).
 * Loop answers from the app's real state and can hand a skill to an account in one click.
 * The open thread, the draft and questions in flight live in chatStore, so leaving the page
 * and coming back keeps you where you were, with the answer when it arrives.
 */
export function Chat({ ctx, data, tick, mention }: { ctx: Ctx; data: TodayView | null; tick: number; mention?: string }) {
  const [threads, setThreads] = useState<ThreadView[]>([]);
  const st = useChat();
  const sel = st.sel;
  const text = st.draft;
  const msgs = sel === TODAY || sel === "" ? [] : st.msgs[sel] ?? [];
  const waiting = pendingIn(sel);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const loadThreads = () => loop.threads().then(setThreads).catch(() => {});
  useEffect(() => { loadThreads(); }, [tick]);
  useEffect(() => { setChatVisible(true); if (sel && sel !== TODAY) reload(sel); return () => setChatVisible(false); }, []);
  useEffect(() => { box.current?.scrollTo({ top: sel === TODAY ? 0 : 1e6 }); }, [msgs.length, waiting.length, sel]);
  useEffect(() => { if (st.error) { ctx.toast(st.error, true); clearError(); } }, [st.error]);
  // 「在对话里聊它」: start a fresh thread with the account quoted.
  useEffect(() => {
    if (!mention) return;
    const a = data?.accounts.find((x) => x.id === mention);
    select("");
    setDraft(a ? `关于 ${a.handle}：` : "");
    setTimeout(() => input.current?.focus(), 50);
  }, [mention]);

  const send = (t = text) => { if (t.trim()) ask(t, loadThreads); };

  const act = async (m: MessageView) => {
    const a = m.action;
    if (!a || a.done) return;
    try {
      if (a.kind === "assign" && a.skillId && a.accountId) {
        await loop.assign(a.accountId, a.skillId, a.schedule ?? "", null, null, true);
        await loop.actionDone(m.id);
        ctx.toast(`已交给 Loop · ${skillTitle(a.skillId)}马上先做一次`);
        ctx.refresh();
        reload(sel);
      } else if (a.kind === "open" && a.page) {
        if (a.page === "space") ctx.go({ page: "space", id: "ops" });
        else ctx.go({ page: a.page as any, id: a.accountId ?? undefined });
      }
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };

  const cur = threads.find((t) => t.id === sel);
  const need = (data?.asks.length ?? 0) + (data?.drafts.length ?? 0);
  const QR = sel === TODAY
    ? ["今天各个号怎么样？", "哪条笔记表现最好？", "帮我每 2 小时回一次评论"]
    : ["进度怎么样？", "接下来做什么？"];

  return (
    <div className="cv">
      <div className="cl">
        <div className="lead"><span className="ava"><Logo size={22} /></span><div><div className="t1">Loop</div><div className="t2">你的运营总监</div></div></div>
        <div className="cl-list">
          <div className={`th ${sel === TODAY ? "on" : ""}`} onClick={() => select(TODAY)}>
            <span className="tic">☀</span>
            <div className="bx"><div className="tt">今日 · {new Date().getMonth() + 1} 月 {new Date().getDate()} 日</div><div className="ts">{need ? `${need} 件事需要你` : "都处理好了"}</div></div>
            {need > 0 && <span className="ur" />}
          </div>
          <div className="gh2">话题<button className="btn sm gh" style={{ marginLeft: "auto" }} onClick={() => { select(""); input.current?.focus(); }}>＋ 新话题</button></div>
          {threads.map((t) => (
            <div key={t.id} className={`th ${sel === t.id ? "on" : ""}`} onClick={() => select(t.id)}>
              <span className="tic">#</span>
              <div className="bx"><div className="tt">{t.title}</div><div className="ts">{pendingIn(t.id).length ? "Loop 在想…" : t.sub || ago(t.lastAt)}</div></div>
              {st.unread.includes(t.id) && <span className="ur" />}
            </div>
          ))}
          {threads.length === 0 && <div className="dim" style={{ fontSize: 12, padding: "6px 10px", lineHeight: 1.6 }}>说一件想要的结果，就会开一个话题</div>}
        </div>
      </div>

      <div className="cc">
        <div className="cc-h">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2>{sel === TODAY ? "今日" : cur?.title ?? "新话题"}</h2>
            {cur && <button className="btn sm gh" style={{ marginLeft: "auto" }} onClick={async () => { await loop.deleteThread(cur.id); select(TODAY); loadThreads(); }}>删除话题</button>}
          </div>
          <div className="m">和 Loop · {sel === TODAY ? "每天早上的简报，说一句话就能交代事情" : cur ? `开始于 ${ago(cur.createdAt)}` : "说清楚想要的结果"}</div>
        </div>
        <div className="msgs" ref={box}>
          {sel === TODAY && waiting.length === 0 && <TodayBrief ctx={ctx} data={data} />}
          {msgs.map((m) => (
            <div key={m.id} className={`msg ${m.role === "user" ? "u" : "a"}`}>
              <span className="who">{m.role === "user" ? "你" : <Logo size={16} />}</span>
              <div className="bb">
                {m.text.split("\n").map((l, i) => <p key={i} style={{ margin: "0 0 6px" }}>{l}</p>)}
                {m.action && <ActionBtn a={m.action} onClick={() => act(m)} />}
              </div>
            </div>
          ))}
          {waiting.map((p) => (
            <div key={p.at}>
              <div className="msg u"><span className="who">你</span><div className="bb"><p style={{ margin: 0 }}>{p.text}</p></div></div>
              <div className="msg a" style={{ marginTop: 20 }}><span className="who"><Logo size={16} /></span><div className="bb"><span className="typing"><i /><i /><i /></span></div></div>
            </div>
          ))}
        </div>
        <div className="qr">{QR.map((q) => <button key={q} onClick={() => send(q)}>{q}</button>)}</div>
        <div className="comp">
          <textarea ref={input} value={text} onChange={(e) => setDraft(e.target.value)} placeholder="说你想要的结果，比如「每天下午帮 @树语 刷 15 分钟同类笔记」…"
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
          <div className="bt">
            <button className="btn sm gh" onClick={() => ctx.newTask(undefined, "pub")}>＋ 内容</button>
            <button className="btn sm gh" onClick={() => ctx.newTask()}>交代一件事</button>
            <span className="sp" />
            <span className="kbd">Enter</span>
          </div>
        </div>
      </div>

      <ContextPanel ctx={ctx} data={data} />
    </div>
  );
}

function ActionBtn({ a, onClick }: { a: ChatAction; onClick: () => void }) {
  if (a.done) return <span className="st ok" style={{ display: "inline-block", marginTop: 4 }}>✓ 已交给 Loop</span>;
  const label = a.label || (a.kind === "assign" ? `交给 Loop · ${skillTitle(a.skillId ?? "")}` : "去看看");
  return (
    <div style={{ marginTop: 6, display: "flex", gap: 8, alignItems: "center" }}>
      <button className="btn sm pri" onClick={onClick}>{label}</button>
      {a.kind === "assign" && a.schedule && <span className="dim" style={{ fontSize: 12 }}>{schedText(a.schedule)}</span>}
    </div>
  );
}

/** The pinned「今日」thread: the morning brief built from today's facts. */
function TodayBrief({ ctx, data }: { ctx: Ctx; data: TodayView | null }) {
  if (!data) return null;
  const d = new Date(data.updatedAt);
  return (
    <>
      <div className="dayh">今天 {hhmm(d.getTime())}</div>
      <div className="msg a">
        <span className="who"><Logo size={16} /></span>
        <div className="bb">
          <div className="brief"><h3>{data.sentence}</h3></div>
          {data.asks.map((a) => (
            <div key={a.id} className="need">
              <div className="tx">
                <div className="h"><span className="pd need" />需要你{a.handle ? ` · ${a.handle}` : ""}</div>
                <h4>{a.title}</h4><p>{a.body}</p>
                <div className="acts">{a.phoneId && <button className="btn sm or" onClick={() => ctx.pip(a.phoneId!)}>接管手机</button>}<button className="btn sm gh" onClick={() => ctx.go({ page: "today" })}>去处理</button></div>
              </div>
            </div>
          ))}
          {data.drafts.length > 0 && (
            <div className="need" style={{ borderColor: "var(--line2)", background: "var(--panel)" }}>
              <div className="tx">
                <div className="h"><span className="pd need" />{data.drafts.length} 条回复等你确认</div>
                <p>{data.drafts.slice(0, 2).map((x) => `「${x.context?.comment?.text ?? ""}」→ ${x.text}`).join("；")}</p>
                <div className="acts"><button className="btn sm pri" onClick={() => ctx.go({ page: "today" })}>去确认</button></div>
              </div>
            </div>
          )}
          <div className="blk">
            <div className="blk-h">各个号的汇报<span>只挑值得你知道的</span></div>
            {data.accounts.map((a) => (
              <div key={a.id} className="rep" onClick={() => ctx.go({ page: "acct", id: a.id })} style={{ cursor: "pointer" }}>
                <span className="ava" style={{ width: 30, height: 30 }}>{a.personaName.slice(0, 1) || "号"}</span>
                <div><div>{a.handle} · 粉丝 {fans(a.followers)} <span className={a.delta && a.delta < 0 ? "down" : "up"}>{signed(a.delta)}</span></div><div className="d">{a.statusNote || STATUS[a.status]}</div></div>
                {a.needsYou > 0 ? <span className="badge">{a.needsYou}</span> : <span />}
                <span className="peek" onClick={(e) => { e.stopPropagation(); ctx.pip(a.phoneId); }}>看一眼</span>
              </div>
            ))}
          </div>
          {data.recent.length > 0 && (
            <div className="blk">
              <div className="blk-h">刚刚处理完<span>近 24 小时</span></div>
              {data.recent.slice(0, 6).map((r) => (
                <div key={r.id} className="rep" style={{ gridTemplateColumns: "48px 1fr auto", cursor: "pointer" }} onClick={() => ctx.trace(r.id)}>
                  <span className="mono dim" style={{ fontSize: 11 }}>{hhmm(r.endedAt)}</span>
                  <div>{skillTitle(r.skillId)} · {r.handle}</div>
                  <span className="dim" style={{ fontSize: 11 }}>{r.steps} 步</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function ContextPanel({ ctx, data }: { ctx: Ctx; data: TodayView | null }) {
  const [runs, setRuns] = useState<{ at: number; t: string; who: string }[]>([]);
  useEffect(() => {
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    loop.phoneRuns(null, day0.getTime()).then((rs) => {
      setRuns(rs.filter((r) => r.status === "queued" || r.status === "yielded").slice(0, 6).map((r) => ({ at: r.plannedAt ?? 0, t: skillTitle(r.skillId), who: r.handle ?? "" })));
    }).catch(() => {});
  }, [data?.updatedAt]);
  return (
    <div className="cr">
      <div className="sec">
        <h5>各个号此刻</h5>
        {(data?.accounts ?? []).map((a) => {
          const p = ctx.phones.find((x) => x.id === a.phoneId);
          return (
            <div key={a.id} className="idr" onClick={() => ctx.pip(a.phoneId)}>
              <span className="ava" style={{ width: 30, height: 30 }}>{a.personaName.slice(0, 1) || "号"}</span>
              <div className="bx"><div className="t1">{a.handle}</div><div className="t2">{p?.running ? `正在${p.running}` : p?.next ? `接下来：${p.next}` : "待命"}</div></div>
              {p && <span className={`rg ${p.region}`}>{p.name.slice(0, 4)}</span>}
            </div>
          );
        })}
      </div>
      <div className="sec">
        <h5>接下来<span>今天</span></h5>
        {runs.map((r, i) => <div key={i} className="nx"><span className="t">{hhmm(r.at)}</span><span>{r.t}<small>{r.who}</small></span></div>)}
        {runs.length === 0 && <div className="dim" style={{ fontSize: 12 }}>队列里没有等着的事</div>}
      </div>
    </div>
  );
}
