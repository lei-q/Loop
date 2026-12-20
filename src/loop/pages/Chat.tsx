import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ago, AiSkill, ChatAction, ComputerTask, THINK_LEVEL, ThinkingCaps, ThinkingItem, ThinkLevel, ChatChange, PhoneTask, fans, hhmm, loop, Mem, Mention, MessageMeta, MessageView, onComputerTask, onErrand, PlanStep, schedText, signed, skillTitle, STATUS, ThreadView, TodayView } from "../api";
import type { Ctx } from "../LoopApp";
import { Logo } from "../ui/Logo";
import { Markdown } from "../ui/Markdown";
import { Sheet } from "../ui/Sheet";
import { Dropdown } from "../ui/Dropdown";
import { WaitBack } from "../ui/WaitBack";
import { ComputerTaskCard } from "../ui/ComputerTaskCard";
import { MEM_KIND, MemorySheet } from "../ui/MemorySheet";
import { ask, AskOpts, clearError, Pending, pendingIn, reload, select, setChatVisible, setDraft, setThinkPref, thinkPref, ThinkPref, TODAY, useChat } from "./chatStore";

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
  // Loop saves your message as soon as it is sent, and the thread reloads while the answer is on
  // its way: then your message is already in `msgs`, and the waiting entry only adds Loop's「…」.
  const saved = (p: { text: string; at: number }) => msgs.some((m) => m.role === "user" && m.text.trim() === p.text && m.at >= p.at - 5000);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [delThread, setDelThread] = useState<ThreadView | null>(null);

  const loadThreads = () => loop.threads().then(setThreads).catch(() => {});
  useEffect(() => { loadThreads(); }, [tick]);
  // 交代的事 in this thread: their progress shows on the task cards, live.
  const [errands, setErrands] = useState<PhoneTask[]>([]);
  const [computerTasks, setComputerTasks] = useState<ComputerTask[]>([]);
  useEffect(() => {
    if (!sel || sel === TODAY) { setErrands([]); return; }
    loop.errands(sel).then(setErrands).catch(() => setErrands([]));
    loop.computerTasks(sel).then(setComputerTasks).catch(() => setComputerTasks([]));
    const offComputer = onComputerTask((x) => { if (x.threadId === sel) setComputerTasks((xs) => xs.some((y) => y.id === x.id) ? xs.map((y) => y.id === x.id ? x : y) : [...xs, x]); });
    const offErrand = onErrand((x) => {
      if (x.threadId !== sel) return;
      setErrands((xs) => (xs.some((y) => y.id === x.id) ? xs.map((y) => (y.id === x.id ? x : y)) : [...xs, x]));
      reload(sel);
    });
    return () => { offErrand(); offComputer(); };
  }, [sel, tick]);
  // The 工作单 of this thread: read again when its tasks move and when the thread reloads (a turn ended).
  const [plan, setPlan] = useState<PlanStep[]>([]);
  useEffect(() => {
    if (!sel || sel === TODAY) { setPlan([]); return; }
    loop.threadPlan(sel).then(setPlan).catch(() => setPlan([]));
  }, [sel, tick, msgs.length, errands]);
  useEffect(() => { setChatVisible(true); if (sel && sel !== TODAY) reload(sel); return () => setChatVisible(false); }, []);
  // A skill run started from this topic tells it how it went (the engine reports a change).
  useEffect(() => { if (sel && sel !== TODAY && tick) reload(sel); }, [tick]);
  const streamed = waiting.reduce((n, p) => n + (p.stream?.length ?? 0), 0);
  useEffect(() => { box.current?.scrollTo({ top: sel === TODAY ? 0 : 1e6 }); }, [msgs.length, waiting.length, sel, streamed]);
  useEffect(() => { if (st.error) { ctx.toast(st.error, true); clearError(); } }, [st.error]);
  // 「在对话里聊它」: start a fresh thread with the account quoted.
  useEffect(() => {
    if (!mention) return;
    const a = data?.accounts.find((x) => x.id === mention);
    select("");
    setDraft(a ? `关于 ${a.handle}：` : "");
    setTimeout(() => input.current?.focus(), 50);
  }, [mention]);

  const send = (t = text, opts: AskOpts = {}) => (t.trim() || opts.files?.length ? ask(t, loadThreads, opts) : Promise.resolve(null));
  const removeThread = async (t: ThreadView) => {
    try {
      await loop.deleteThread(t.id);
      if (sel === t.id) select(TODAY);
      loadThreads();
      ctx.toast(`已删除话题「${t.title}」`);
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };

  const act = async (m: MessageView) => {
    const a = m.action;
    if (!a || a.done) return;
    try {
      if (a.kind === "assign" && a.skillId && a.accountId) {
        await loop.assign(a.accountId, a.skillId, a.schedule ?? "", null, a.runSeconds ? { run_seconds: a.runSeconds } : null, true);
        await loop.actionDone(m.id);
        ctx.toast(`已交给 Loop · ${skillTitle(a.skillId)}马上先做一次`);
        ctx.refresh();
        reload(sel);
      } else if (a.kind === "plan" && a.steps?.length) {
        // One press, every step: the skills are handed to their accounts on their own rhythm (no run now, so
        // three of them don't all start on one phone at once).
        for (const st of a.steps) await loop.assign(st.accountId, st.skillId, st.schedule ?? "", null, st.runSeconds ? { run_seconds: st.runSeconds } : null, false);
        await loop.actionDone(m.id);
        ctx.toast(`已排上 ${a.steps.length} 件事，会按各自的节奏去做`);
        ctx.refresh();
        reload(sel);
      } else if (a.kind === "open" && a.page) {
        if (a.page === "sma") ctx.openSma();
        else if (a.page === "space") ctx.go({ page: "space" });
        else ctx.go({ page: a.page as any, id: a.accountId ?? undefined });
      }
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };

  const cur = threads.find((t) => t.id === sel);
  // Accounts and phones, highlighted where Loop names them.
  const atNames = [...(data?.accounts ?? []).map((a) => a.handle), ...ctx.phones.map((p) => p.name)];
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
              <button className="th-x" title="删除话题" onClick={(e) => { e.stopPropagation(); setDelThread(t); }}>✕</button>
            </div>
          ))}
          {threads.length === 0 && <div className="dim" style={{ fontSize: 12, padding: "6px 10px", lineHeight: 1.6 }}>说一件想要的结果，就会开一个话题</div>}
        </div>
      </div>

      <div className="cc">
        <div className="cc-h">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2>{sel === TODAY ? "今日" : cur?.title ?? "新话题"}</h2>
            {cur && <button className="btn sm gh" style={{ marginLeft: "auto" }} onClick={() => setDelThread(cur)}>删除话题</button>}
          </div>
          <div className="m">和 Loop · {sel === TODAY ? "每天早上的简报，说一句话就能交代事情" : cur ? `开始于 ${ago(cur.createdAt)}` : "说清楚想要的结果"}</div>
        </div>
        {plan.length > 0 && <PlanBar plan={plan} />}
        <div className="msgs" ref={box}>
          {computerTasks.map((t) => <ComputerTaskCard key={t.id} task={t} onChange={() => loop.computerTasks(sel).then(setComputerTasks).catch(() => {})} />)}
          {sel === TODAY && waiting.length === 0 && <TodayBrief ctx={ctx} data={data} />}
          {msgs.map((m) => (
            <div key={m.id} className={`msg ${m.role === "user" ? "u" : "a"}`}>
              <span className="who">{m.role === "user" ? "你" : <Logo size={16} />}</span>
              <div className="bb">
                {m.role === "user" && <MetaChips meta={m.meta} />}
                {m.role === "loop" && (m.thinking?.timeline?.length
                  ? <ThinkingBlock timeline={m.thinking.timeline} ms={m.thinking.ms} />
                  : m.steps && m.steps.length > 0 && <Steps steps={m.steps} />)}
                {m.role === "user" ? m.text.split("\n").map((l, i) => <p key={i} style={{ margin: "0 0 6px" }}><Mentioned text={l} names={m.meta?.mentions ?? []} /></p>) : <Markdown text={m.text} names={atNames} />}
                {m.role === "loop" && <DocActions ctx={ctx} text={m.text} />}
                {m.role === "loop" && m.changes && m.changes.length > 0 && <Changes ctx={ctx} m={m} onUndone={() => reload(sel)} />}
                {m.action?.kind === "do" ? (
                  <TaskCard ctx={ctx} m={m} hasAsk={msgs.some((x) => x.action?.kind === "errand" && x.action.errandId === m.action?.errandId && x.action.stage === "ask")} errand={errands.find((x) => x.id === m.action?.errandId)} onChange={() => { reload(sel); loop.errands(sel).then(setErrands).catch(() => {}); }}
                    onEdit={() => { setDraft("改一下："); setTimeout(() => input.current?.focus(), 30); }} />
                ) : m.action?.kind === "errand" ? (
                  <ErrandReply ctx={ctx} m={m} msgs={msgs} errand={errands.find((x) => x.id === m.action?.errandId)} onChange={() => { reload(sel); loop.errands(sel).then(setErrands).catch(() => {}); }} />
                ) : m.action?.kind === "skill_run" ? (
                  <span className="dim" style={{ fontSize: 11.5, display: "inline-block", marginTop: 4 }}>跑一次 · {skillTitle(m.action.skillId ?? "")}</span>
                ) : m.action && <ActionBtn a={m.action} onClick={() => act(m)} />}
              </div>
            </div>
          ))}
          {waiting.map((p) => (
            // A Fragment, not a <div>: 「.msg.u」aligns itself right as a child of the column
            // list. Inside a wrapper it stood left while Loop was still answering.
            <Fragment key={p.at}>
              {!saved(p) && <div className="msg u"><span className="who">你</span><div className="bb"><MetaChips meta={p.meta ?? null} />{p.text && <p style={{ margin: 0 }}><Mentioned text={p.text} names={p.meta?.mentions ?? []} /></p>}</div></div>}
              <div className="msg a"><span className="who"><Logo size={16} /></span><div className="bb">
                {(p.thinking || (p.timeline?.length ?? 0) > 0) && <LiveThinking p={p} />}
                {p.stream?.trim() ? <Markdown text={p.stream} names={atNames} /> : !(p.timeline?.length) && <span className="typing"><i /><i /><i /></span>}
              </div></div>
            </Fragment>
          ))}
        </div>
        <TakenBanner ctx={ctx} send={send} />
        <div className="qr">{QR.map((q) => <button key={q} onClick={() => send(q)}>{q}</button>)}</div>
        <Composer ctx={ctx} data={data} input={input} text={text} send={send} capsTick={`${tick}-${msgs.length}`} />
      </div>

      <ContextPanel ctx={ctx} data={data} tick={`${sel}-${msgs.length}`} />
      {delThread && (
        <Sheet icon="⊖" title={`删除话题「${delThread.title}」`} width={460} onClose={() => setDelThread(null)}
          foot={<><span className="sp" /><button className="btn gh" onClick={() => setDelThread(null)}>取消</button>
            <button className="btn rd" onClick={() => { const t = delThread; setDelThread(null); removeThread(t); }}>删除</button></>}>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.7 }}>这个话题里的对话会一起删除，不能恢复。已经交给 Loop 的事不受影响。</p>
        </Sheet>
      )}
    </div>
  );
}

/**
 * While the user holds a phone, Loop cannot look at it or touch it, and a chat that needs it has nothing to say but "you are
 * in the way". This is the way out: hand the phone back and tell the chat to go on with what it was doing.
 */
function TakenBanner({ ctx, send }: { ctx: Ctx; send: (t?: string, opts?: AskOpts) => Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  const held = ctx.phones.filter((p) => ctx.taken.includes(p.id));
  if (held.length === 0) return null;
  const giveBack = async () => {
    setBusy(true);
    try {
      for (const p of held) await loop.takeover(p.id, false);
      ctx.refresh();
      await send("我把手机交还给你了，接着刚才的事。");
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="taken-bar">
      <span>你正在接管 {held.map((p) => p.name).join("、")}：Loop 暂时看不到、也动不了手机</span>
      <button className="btn sm pri" disabled={busy} onClick={giveBack}>交还给 Loop 并接着做</button>
    </div>
  );
}

/** A reply long enough to be a document (a write-up, a table, a list of findings), not a one-line answer. */
const isDocument = (t: string) => t.trim().length >= 150 || /^#{1,4}\s/m.test(t) || /^\|.+\|\s*$/m.test(t);

/** The file name a document gets: its first heading, else the time. Nothing a file system rejects. */
export function docFileName(text: string, now = new Date()): string {
  const h = text.match(/^\s{0,3}#{1,4}\s+(.+)$/m)?.[1] ?? "";
  const clean = h.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/[#*`_~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${clean || `Loop 文档 ${stamp}`}.md`;
}

/** 复制 / 保存为 Word / 保存为 Markdown under a reply that is a document: it can leave the page (for other tools, for sharing). */
function DocActions({ ctx, text }: { ctx: Ctx; text: string }) {
  if (!isDocument(text)) return null;
  const copy = async () => {
    try { await writeText(text); ctx.toast("已复制，可以粘贴到别的工具里"); } catch (e) { ctx.toast(String(e), true); }
  };
  // The name comes from the first heading; the extension from the button.
  const saveAs = async (word: boolean) => {
    try {
      const name = docFileName(text).replace(/\.md$/, "");
      const path = await save(word
        ? { defaultPath: `${name}.docx`, filters: [{ name: "Word 文档", extensions: ["docx"] }] }
        : { defaultPath: `${name}.md`, filters: [{ name: "Markdown 文档", extensions: ["md"] }, { name: "纯文本", extensions: ["txt"] }] });
      if (!path) return;
      const saved = word ? await loop.saveDocx(path, text) : await loop.saveText(path, text);
      ctx.toast(`已保存：${saved}`);
    } catch (e) { ctx.toast(String(e), true); }
  };
  return (
    <div className="docact">
      <button className="btn sm gh" title="复制全文（Markdown）" onClick={copy}>复制</button>
      <button className="btn sm gh" title="存成 Word 文档（.docx），标题、列表、表格都保留，可以直接发给别人" onClick={() => saveAs(true)}>保存为 Word</button>
      <button className="btn sm gh" title="存成 Markdown 文件（.md），可以导进别的工具" onClick={() => saveAs(false)}>保存为 Markdown</button>
    </div>
  );
}

/** 「@」ed names in a message, highlighted. */
function Mentioned({ text, names }: { text: string; names: string[] }) {
  const ns = [...new Set(names.filter(Boolean).map((n) => `@${n.replace(/^@/, "")}`))].sort((a, b) => b.length - a.length);
  if (!ns.length) return <>{text}</>;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${ns.map(esc).join("|")})`, "g"));
  return <>{parts.map((p, i) => (ns.includes(p) ? <span key={i} className="at">{p}</span> : p))}</>;
}

/** The 工作单 as one line (how far it is), opened to every step and what each came to. */
function PlanBar({ plan }: { plan: PlanStep[] }) {
  const [open, setOpen] = useState(false);
  const done = plan.filter((s) => s.status === "done" || s.status === "skipped").length;
  const cur = plan.find((s) => s.status === "doing") ?? plan.find((s) => s.status === "todo");
  const mark = { done: "✓", doing: "▶", failed: "✕", skipped: "–", todo: "○" } as const;
  return (
    <div className="plan">
      <div className="plan-h" onClick={() => setOpen(!open)} title={open ? "收起" : "展开"}>
        <span>工作单</span>
        <span className="plan-n">{done}/{plan.length}</span>
        <span className="plan-bar"><i style={{ width: `${(done / plan.length) * 100}%` }} /></span>
        <span className="dim" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "50%" }}>{done === plan.length ? "都办完了" : cur ? `${cur.status === "doing" ? "正在做" : "下一步"}：${cur.text}` : "有一步没办成"}</span>
        <span>{open ? "⌃" : "⌄"}</span>
      </div>
      {open && (
        <div className="plan-l">
          {plan.map((s) => (
            <div key={s.seq} className={`plan-s ${s.status}`}>
              <span className="plan-m">{mark[s.status]}</span>
              <span>{s.text}{s.note && <span className="plan-note"> · {s.note}</span>}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** What Loop looked up on the way to the answer (its tool calls), folded to one line. */
function Steps({ steps }: { steps: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`steps ${open ? "open" : ""}`} onClick={() => setOpen(!open)} title={open ? "收起" : "展开"}>
      <span className="steps-ic">⌕</span>
      {open ? <div className="steps-l">{steps.map((x, i) => <div key={i}>{x}</div>)}</div> : <span className="steps-1">{steps.length > 1 ? `${steps[0]} 等 ${steps.length} 步` : steps[0]}</span>}
      <span className="steps-car">{open ? "⌃" : "⌄"}</span>
    </div>
  );
}

const secs = (ms: number) => Math.max(1, Math.round(ms / 1000));

/**
 * 思考: what Loop thought, with the lookups in between, in order. Folded to「已思考 N 秒」unless
 * opened; while Loop is still thinking (`live`) it is open, with a running count.
 */
export function ThinkingBlock({ timeline, ms, live, open: given }: { timeline: ThinkingItem[]; ms?: number; live?: boolean; open?: boolean }) {
  const [mine, setMine] = useState<boolean | null>(null);
  const open = mine ?? given ?? false;
  const body = useRef<HTMLDivElement>(null);
  // While it thinks, keep the newest line in view.
  useEffect(() => { if (live && open && body.current) body.current.scrollTop = body.current.scrollHeight; }, [timeline, live, open]);
  const head = live ? `思考中… ${secs(ms ?? 0)} 秒` : `已思考 ${secs(ms ?? 0)} 秒`;
  return (
    <div className={`think ${open ? "open" : ""} ${live ? "live" : ""}`}>
      <button type="button" className="think-h" onClick={() => setMine(!open)} title={open ? "收起" : "展开"}>
        <span className="think-car">{open ? "▾" : "▸"}</span>{live && <span className="think-dot">✻</span>}{head}
      </button>
      {open && (
        <div className="think-b" ref={body}>
          {timeline.length === 0 && <div className="think-e">还在想，没有可显示的内容…</div>}
          {timeline.map((x, i) => (x.t === "think"
            ? <div key={i} className="think-t">{x.text.trim()}</div>
            : <div key={i} className="think-s">⌕ {x.label}</div>))}
        </div>
      )}
    </div>
  );
}

/** A question still being answered: open while Loop thinks, folded once the answer starts. */
function LiveThinking({ p }: { p: Pending }) {
  const answering = !!p.stream?.trim();
  const [now, setNow] = useState(Date.now());
  const [doneAt, setDoneAt] = useState<number | null>(null);
  useEffect(() => {
    if (answering) { setDoneAt((d) => d ?? Date.now()); return; }
    setDoneAt(null);
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [answering]);
  const ms = (doneAt ?? now) - p.at;
  return <ThinkingBlock key={answering ? "folded" : "live"} timeline={p.timeline ?? []} ms={ms} live={!answering} open={!answering} />;
}

/**
 * The 思考 switch by the chat box: on / off and 浅 / 中 / 深, remembered for every topic. What the
 * 对话's model can do decides how it shows: unable → greyed with why; always thinks → off only hides.
 */
function ThinkToggle({ pref, setPref, caps }: { pref: ThinkPref; setPref: (p: ThinkPref) => void; caps: ThinkingCaps | null }) {
  const no = caps?.support === "no";
  const on = pref.on && !no;
  const title = no
    ? caps?.reason ?? "当前对话模型不支持思考"
    : caps?.alwaysOn
      ? `${caps.model} 总会思考：打开时显示它想了什么，关掉只是不显示`
      : on ? "思考已打开：回答前先想一想，过程显示在回复上方（更慢、更费一些）" : "打开后，回答前先想一想，过程显示在回复上方（更慢、更费一些）";
  return (
    <span className={`thk ${on ? "on" : ""} ${no ? "no" : ""}`}>
      <button type="button" className="btn sm gh thk-b" disabled={no} title={title} aria-pressed={on}
        onMouseDown={(e) => e.preventDefault()} onClick={() => setPref({ ...pref, on: !pref.on })}>
        <span className="thk-dot">{on ? "◉" : "○"}</span><span className="bl"> 思考</span>
      </button>
      {on && (
        <Dropdown size="sm" className="thk-l pill" value={pref.level} disabled={caps ? !caps.levels : false}
          items={(Object.keys(THINK_LEVEL) as ThinkLevel[]).map((l) => ({ value: l, label: THINK_LEVEL[l], note: l === "low" ? "快、省" : l === "high" ? "慢、贵，适合复杂规划" : undefined }))}
          onChange={(v) => setPref({ ...pref, level: v as ThinkLevel })} />
      )}
    </span>
  );
}

const FIELDS: [string, string][] = [["name", "名字"], ["voice", "一句话性格"], ["rules", "底线"], ["goal", "目标"], ["bio", "人物背景"]];
const show = (v: any) => (Array.isArray(v) ? v.join("；") : String(v ?? "")).trim();

/** What Loop changed by itself (人设, 记忆): already saved, each with 撤销. */
function Changes({ ctx, m, onUndone }: { ctx: Ctx; m: MessageView; onUndone: () => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const undo = async (i: number) => {
    try {
      const l = await loop.chatUndo(m.id, i);
      ctx.toast(`已撤销：${l}`);
      ctx.refresh();
      onUndone();
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  return (
    <div className="chg">
      {(m.changes ?? []).map((c: ChatChange, i) => {
        const diff = c.kind === "persona" ? FIELDS.filter(([k]) => show(c.before?.[k]) !== show(c.after?.[k])) : [];
        return (
          <div key={i} className={`chg-it ${c.undone ? "undone" : ""}`}>
            <div className="chg-h">
              <span className="chg-ic">{c.undone ? "↺" : "✓"}</span>
              <span className="chg-l">{c.label}{c.undone && <span className="dim">（已撤销）</span>}</span>
              {diff.length > 0 && <button className="btn sm gh" onClick={() => setOpen(open === i ? null : i)}>{open === i ? "收起" : "看看改了什么"}</button>}
              <button className="btn sm gh" onClick={() => ctx.go({ page: "acct", id: c.accountId })}>去看人设</button>
              {!c.undone && <button className="btn sm gh" onClick={() => undo(i)}>撤销</button>}
            </div>
            {open === i && (
              <div className="chg-d">
                {diff.map(([k, l]) => (
                  <div key={k} className="chg-f">
                    <b>{l}</b>
                    {show(c.before?.[k]) && <div className="chg-old">{show(c.before?.[k])}</div>}
                    <div className="chg-new">{show(c.after?.[k]) || <span className="dim">（清空）</span>}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** What came with a message of yours: picked skills and attached files. */
function MetaChips({ meta }: { meta: MessageMeta | null }) {
  const ks = meta?.skills?.filter(Boolean) ?? [];
  const fs = meta?.files?.filter(Boolean) ?? [];
  if (!ks.length && !fs.length) return null;
  return (
    <div className="mchips">
      {ks.map((k) => <span key={`k${k}`} className="mchip sk">/ {k}</span>)}
      {fs.map((f) => <span key={`f${f}`} className="mchip">📎 {f}</span>)}
    </div>
  );
}

const ATTACH_EXT = ["png", "jpg", "jpeg", "webp", "gif", "pdf", "mp4", "mov", "m4v", "webm", "txt", "md", "csv", "tsv", "json", "yaml", "yml", "xml", "html", "log"];
/** The tallest the chat box grows before it scrolls. */
const MAX_INPUT_H = 200;

type Pop = { kind: "@" | "/"; query: string; start: number; hi: number };
type Cand = { key: string; label: string; sub: string; icon: string; pick: () => void };

/**
 * The chat box. 「@」 picks a phone or an account the message is about (they go to Loop with it),
 * 「/」 picks a skill for the model (写文档, 网页搜索 …, from skills/ai), 📎 attaches local images,
 * videos and files. Enter sends, Shift+Enter is a new line.
 */
function Composer({ ctx, data, input, text, send, capsTick }: {
  ctx: Ctx; data: TodayView | null; input: React.RefObject<HTMLTextAreaElement | null>; text: string;
  send: (t: string, opts: AskOpts) => Promise<string | null>;
  /** Changes when what the model can do may have (settings, an answer that taught something). */
  capsTick: string;
}) {
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [skills, setSkills] = useState<AiSkill[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [all, setAll] = useState<AiSkill[]>([]);
  const [pop, setPop] = useState<Pop | null>(null);
  // 思考: the switch (remembered) and what the 对话's model can do, asked again as things change.
  const [think, setThink] = useState<ThinkPref>(thinkPref);
  const [caps, setCaps] = useState<ThinkingCaps | null>(null);
  const updateThink = (p: ThinkPref) => { setThink(p); setThinkPref(p); };
  useEffect(() => { loop.chatThinking().then(setCaps).catch(() => setCaps(null)); }, [capsTick]);
  const alive = useRef(true);
  const hl = useRef<HTMLDivElement>(null);
  // The popup closes shortly after the box loses focus (so a click on an item still lands). A
  // quick click on「/ 技能」blurs the box on mouse-down and opens the popup on mouse-up, and the
  // pending close then shut it again: the popup only showed when the click was slow.
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelClose = () => { if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; } };
  useEffect(() => () => cancelClose(), []);
  useEffect(() => { loop.chatSkills().then(setAll).catch(() => setAll([])); return () => { alive.current = false; }; }, []);

  const mentionText = (m: Mention) => `@${m.label.replace(/^@/, "")}`;
  const cands: Cand[] = !pop ? [] : pop.kind === "@"
    ? [
        ...(data?.accounts ?? []).map((a) => ({ kind: "account" as const, id: a.id, label: a.handle, sub: `账号 · ${a.personaName || "未分组"}`, icon: a.personaName.slice(0, 1) || "号" })),
        ...ctx.phones.map((p) => ({ kind: "phone" as const, id: p.id, label: p.name, sub: `手机 · ${p.accounts.length ? p.accounts.join("、") : "还没有账号"}`, icon: "▯" })),
      ]
        .filter((c) => !pop.query || c.label.toLowerCase().includes(pop.query.toLowerCase()) || c.sub.includes(pop.query))
        .slice(0, 8)
        .map((c) => ({ key: `${c.kind}:${c.id}`, label: c.label, sub: c.sub, icon: c.icon, pick: () => insertMention({ kind: c.kind, id: c.id, label: c.label }) }))
    : all
        .filter((k) => !skills.some((x) => x.id === k.id))
        .filter((k) => !pop.query || k.name.includes(pop.query) || k.id.includes(pop.query.toLowerCase()) || k.description.includes(pop.query))
        .map((k) => ({ key: k.id, label: k.name, sub: k.description, icon: k.icon || "◇", pick: () => pickSkill(k) }));

  // Which popup (if any) the text before the caret asks for.
  const detect = (value: string, caret: number) => {
    cancelClose();
    const before = value.slice(0, caret);
    const m = before.match(/(^|\s)([@/])([^\s@/]{0,20})$/);
    setPop(m ? { kind: m[2] as "@" | "/", query: m[3], start: caret - m[3].length - 1, hi: 0 } : null);
    // Skills may have been added to ~/.loop/skills since: fetch them again when「/」opens.
    if (m && m[2] === "/" && m[3] === "") loop.chatSkills().then((v) => alive.current && setAll(v)).catch(() => {});
  };
  const replaceToken = (insert: string) => {
    if (!pop) return;
    const el = input.current;
    const caret = el?.selectionStart ?? text.length;
    const next = text.slice(0, pop.start) + insert + text.slice(caret);
    setDraft(next);
    setPop(null);
    requestAnimationFrame(() => { const at = pop.start + insert.length; el?.focus(); el?.setSelectionRange(at, at); });
  };
  const insertMention = (m: Mention) => {
    replaceToken(`${mentionText(m)} `);
    setMentions((xs) => (xs.some((x) => x.kind === m.kind && x.id === m.id) ? xs : [...xs, m]));
  };
  const pickSkill = (k: AiSkill) => {
    replaceToken("");
    setSkills((xs) => [...xs, k]);
  };
  const typeAtCaret = (ch: string) => {
    const el = input.current;
    const at = el?.selectionStart ?? text.length;
    const pre = text.slice(0, at);
    const ins = (pre && !/\s$/.test(pre) ? " " : "") + ch;
    const next = pre + ins + text.slice(at);
    setDraft(next);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + ins.length, at + ins.length); detect(next, at + ins.length); });
  };
  const attach = async () => {
    const r = await open({ multiple: true, filters: [{ name: "图片、视频、PDF 和文本", extensions: ATTACH_EXT }] });
    if (!r) return;
    const picked = Array.isArray(r) ? r : [r];
    setFiles((xs) => [...xs, ...picked.filter((f) => !xs.includes(f))].slice(0, 10));
  };
  // Files dragged onto the window join the message like picked ones. While a phone is being taken over the same drop
  // belongs to the phone (Clip.tsx useDropToPhone), so the chat leaves it alone then.
  const takenNow = useRef(false);
  takenNow.current = ctx.taken.length > 0;
  const toastRef = useRef(ctx.toast);
  toastRef.current = ctx.toast;
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    let un: Promise<() => void>;
    try {
      un = getCurrentWebview().onDragDropEvent((ev) => {
        const p = ev.payload;
        if (takenNow.current) return;
        setDropping(p.type === "enter" || p.type === "over");
        if (p.type !== "drop" || !p.paths.length) return;
        const ok = p.paths.filter((f) => ATTACH_EXT.includes((f.split(".").pop() ?? "").toLowerCase()));
        if (ok.length) setFiles((xs) => [...xs, ...ok.filter((f) => !xs.includes(f))].slice(0, 10));
        if (ok.length < p.paths.length) toastRef.current(`有 ${p.paths.length - ok.length} 个文件没加上：只收图片、视频、PDF 和文本（文件夹不行）`, true);
      });
    } catch {
      return; // not inside the app window (dev preview): no file drop
    }
    return () => { un.then((f) => f()).catch(() => {}); };
  }, []);
  // Every phone and account by its「@」text: typed by hand counts as much as picked.
  const known: Mention[] = [
    ...(data?.accounts ?? []).map((a) => ({ kind: "account" as const, id: a.id, label: a.handle })),
    ...ctx.phones.map((p) => ({ kind: "phone" as const, id: p.id, label: p.name })),
  ];
  // The box grows with what is typed, up to MAX_INPUT_H, then scrolls; it goes back to one-and-a-bit lines when emptied (after a send).
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_H)}px`;
    el.style.overflowY = el.scrollHeight > MAX_INPUT_H ? "auto" : "hidden";
  }, [text, input]);
  const inText = (t: string) => {
    const out: Mention[] = [];
    for (const m of [...mentions, ...known]) {
      if (t.includes(mentionText(m)) && !out.some((x) => x.kind === m.kind && x.id === m.id) && !out.some((x) => mentionText(x) === mentionText(m))) out.push(m);
    }
    return out;
  };
  const marked = inText(text).map(mentionText);
  const submit = () => {
    if (!text.trim() && !files.length) return;
    // Only the mentions still in the text count (picked or typed).
    const kept = inText(text);
    const sent = { mentions: kept, skills, files };
    setMentions([]); setSkills([]); setFiles([]); setPop(null);
    const thinking = think.on && caps?.support !== "no" ? think.level : null;
    send(text, { mentions: kept, skills: skills.map((k) => ({ id: k.id, name: k.name })), files, thinking }).then((r) => {
      // Failed: the text comes back (chatStore), bring back what went with it.
      if (r === null && alive.current) { setMentions(sent.mentions); setSkills(sent.skills); setFiles(sent.files); }
    });
  };
  const key = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (pop && cands.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setPop({ ...pop, hi: (pop.hi + 1) % cands.length }); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setPop({ ...pop, hi: (pop.hi - 1 + cands.length) % cands.length }); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); cands[pop.hi]?.pick(); return; }
    }
    if (pop && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setPop(null); return; }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    if (e.key === "Backspace" && !text && skills.length) setSkills(skills.slice(0, -1));
  };
  const name = (f: string) => f.split(/[\\/]/).pop() ?? f;

  return (
    <div className={`comp${dropping ? " drop" : ""}`}>
      {pop && (
        <div className="cpop">
          <div className="cpop-h">{pop.kind === "@" ? "点名一部手机或一个账号" : "给这条消息选个技能"}</div>
          {cands.map((c, i) => (
            <div key={c.key} className={`cpop-it ${i === pop.hi ? "hi" : ""}`} onMouseEnter={() => setPop({ ...pop, hi: i })} onMouseDown={(e) => { e.preventDefault(); c.pick(); }}>
              <span className="cpop-ic">{c.icon}</span>
              <div className="cpop-t"><b>{c.label}</b><span>{c.sub}</span></div>
            </div>
          ))}
          {cands.length === 0 && <div className="cpop-e">{pop.kind === "@" ? "没有匹配的手机或账号" : all.length ? "没有匹配的技能" : "还没有技能：设置 → 对话技能 → 打开技能文件夹"}</div>}
          {pop.kind === "/" && (
            <div className="cpop-f" onMouseDown={(e) => e.preventDefault()}>
              想要自己的技能？
              <a onClick={() => { setPop(null); ctx.go({ page: "settings", tab: "skills" }); }}>写一个对话技能</a>（一个 .md 文件）·
              <a onClick={() => { setPop(null); ctx.go({ page: "phones" }); }}>在手机上示范一遍</a>（记成自己的流程）
            </div>
          )}
        </div>
      )}
      {(skills.length > 0 || files.length > 0) && (
        <div className="cchips">
          {skills.map((k) => <span key={k.id} className="cchip skill" title={k.description}>{k.icon} {k.name}<button onClick={() => setSkills(skills.filter((x) => x.id !== k.id))}>✕</button></span>)}
          {files.map((f) => <span key={f} className="cchip" title={f}>📎 {name(f)}<button onClick={() => setFiles(files.filter((x) => x !== f))}>✕</button></span>)}
        </div>
      )}
      <div className="cin">
        {/* Same text behind the box, with the「@」names marked: they show through. */}
        <div className="cin-hl" ref={hl} aria-hidden><Mentioned text={text} names={marked} />{"\n"}</div>
        <textarea ref={input} value={text} placeholder={`说你想要的结果，比如「每天下午帮 ${data?.accounts[0]?.handle ?? "@账号名"} 刷 15 分钟同类笔记」· @ 点名手机或账号 · / 选技能`}
          onChange={(e) => { setDraft(e.target.value); detect(e.target.value, e.target.selectionStart); }}
          onClick={(e) => detect(text, e.currentTarget.selectionStart)}
          onScroll={(e) => { if (hl.current) hl.current.scrollTop = e.currentTarget.scrollTop; }}
          onFocus={cancelClose}
          onBlur={() => { cancelClose(); closeTimer.current = setTimeout(() => setPop(null), 120); }}
          onKeyDown={key} />
      </div>
      <div className="bt">
        <div className="bt-l">
          <button className="btn sm gh" title="点名手机或账号" onMouseDown={(e) => e.preventDefault()} onClick={() => typeAtCaret("@")}><span className="bi">@</span><span className="bl"> 点名</span></button>
          <button className="btn sm gh" title="给模型选技能" onMouseDown={(e) => e.preventDefault()} onClick={() => typeAtCaret("/")}><span className="bi">/</span><span className="bl"> 技能</span></button>
          <button className="btn sm gh" title="附上图片、视频或文件" onClick={attach}><span className="bi">📎</span><span className="bl"> 附件</span></button>
          <ThinkToggle pref={think} setPref={updateThink} caps={caps} />
          <PlusMenu items={[
            { label: "＋ 内容", note: "发一篇笔记", run: () => ctx.newTask(undefined, "pub") },
            { label: "交代一件事", note: "定时或重复的任务", run: () => ctx.newTask() },
          ]} />
        </div>
        <button className="btn sm pri bt-send" title="发送（Enter）· Shift+Enter 换行" disabled={!text.trim() && !files.length} onClick={submit}>发送<span className="kbd">Enter</span></button>
      </div>
    </div>
  );
}

/**
 * The 「＋」 menu by the chat box: what is rarely needed (发内容, 交代一件事) lives here so the
 * row stays short. It never takes focus from the box, same as the @ and / buttons.
 */
function PlusMenu({ items }: { items: { label: string; note?: string; run: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className={`dd up pm ${open ? "open" : ""}`} ref={box}>
      <button type="button" className="btn sm gh" title="更多：发内容、交代一件事" aria-haspopup="menu" aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)}>＋<span className="bl"> 更多</span></button>
      {open && (
        <div className="dd-pop" role="menu">
          {items.map((x) => (
            <div key={x.label} role="menuitem" className="dd-it" onMouseDown={(e) => { e.preventDefault(); setOpen(false); x.run(); }}>
              <div className="dd-l"><span>{x.label}</span></div>
              {x.note && <div className="dd-n">{x.note}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ActionBtn({ a, onClick }: { a: ChatAction; onClick: () => void }) {
  if (a.done) {
    if (a.kind === "plan") return <span className="st ok" style={{ display: "inline-block", marginTop: 4 }}>✓ 已排上 {a.steps?.length ?? 0} 件事</span>;
    return a.kind === "assign" ? <span className="st ok" style={{ display: "inline-block", marginTop: 4 }}>✓ 已交给 Loop</span> : null;
  }
  const label = a.label || (a.kind === "assign" ? `交给 Loop · ${skillTitle(a.skillId ?? "")}` : "去看看");
  return (
    <div style={{ marginTop: 6 }}>
      {/* A plan lists what pressing the button hands over, so it is not a blind yes. */}
      {a.kind === "plan" && a.steps && (
        <div className="planst">
          {a.steps.map((st, i) => (
            <span key={i} className="mchip">{skillTitle(st.skillId)}{st.schedule ? ` · ${schedText(st.schedule)}` : ""}</span>
          ))}
        </div>
      )}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button className="btn sm pri" onClick={onClick}>{label}</button>
        {a.kind === "assign" && a.schedule && <span className="dim" style={{ fontSize: 12 }}>{schedText(a.schedule)}</span>}
      </div>
    </div>
  );
}

const ERRAND_STATUS: Record<PhoneTask["status"], string> = {
  running: "正在手机上做", asking: "等你回答", need_you: "等你处理", paused: "你接管了手机，交还后接着做",
  done: "做完了", failed: "没办成", stopped: "停下了",
};

/**
 * 交代一件事: the task Loop will do on a phone. 开始 starts it; then the card shows what it is
 * doing, step by step, with 停止 / 接着做 and the trace.
 */
function TaskCard({ ctx, m, errand, hasAsk, onChange, onEdit }: { hasAsk: boolean; ctx: Ctx; m: MessageView; errand?: PhoneTask; onChange: () => void; onEdit: () => void }) {
  const a = m.action!;
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const phone = ctx.phones.find((p) => p.id === a.phoneId);
  const run = (f: () => Promise<unknown>) => async () => {
    setBusy(true);
    try { await f(); onChange(); } catch (e) { ctx.toast(String(e), true); } finally { setBusy(false); }
  };
  const live = errand && !["done", "failed", "stopped"].includes(errand.status);
  const steps = errand?.steps ?? [];
  const shown = all ? steps : steps.slice(-5);
  return (
    <div className="ncard task" data-testid="task-card">
      <div className="tx">
        <div className="h"><span className={`pd ${live ? "or" : ""}`} />交代给 Loop · {phone?.name ?? "手机"}{errand && <span className="task-st">{ERRAND_STATUS[errand.status]}</span>}</div>
        <h4>{a.goal}</h4>
        {a.allow?.some((word) => word === "点赞" || word === "赞") && <p className="task-allow">本次允许点赞</p>}
        {!errand && !a.errandId && <p className="dim" style={{ fontSize: 12 }}>点开始后 Loop 会占用这部手机，正在跑的事先让一让；缺什么会在这里问你。</p>}
        {!errand && !a.errandId && (
          <div className="acts">
            <button className="btn sm pri" disabled={busy} onClick={run(() => loop.errandStart(m.id))}>开始</button>
            <button className="btn sm gh" onClick={onEdit}>改一下</button>
          </div>
        )}
        {errand && (
          <>
            {steps.length > 0 && (
              <div className="task-steps">
                {steps.length > 5 && !all && <button className="lnk" onClick={() => setAll(true)}>前面还有 {steps.length - 5} 步</button>}
                {shown.map((x, i) => <span key={i} className="task-step">{x}</span>)}
                {live && errand.status === "running" && <span className="typing"><i /><i /><i /></span>}
              </div>
            )}
            {errand.status === "asking" && errand.question && (!hasAsk || errand.question.kind === "commit") && <>
              <p style={{ whiteSpace: "pre-wrap" }}>{errand.question.text}</p>
              <div className="acts">{errand.question.options?.map((option) => (
                <button key={option} className="btn sm" disabled={busy} onClick={run(() => loop.errandAnswer(errand.id, option))}>{option}</button>
              ))}</div>
            </>}
            {live && <WaitBack phone={phone} />}
            {errand.mode === "sma" && errand.result && <p>{errand.result}</p>}
            {errand.mode === "sma" && errand.status === "stopped" && errand.runId && <p>如操作已提交，请先在手机上核实，不要重复执行。</p>}
            {errand.error && errand.status !== "done" && <p className="task-err">{errand.error}</p>}
            <div className="acts">
              {live && !(errand.mode === "sma" && errand.status === "asking") && <button className="btn sm" disabled={busy} onClick={run(() => loop.errandStop(errand.id))}>停止</button>}
              {errand.mode !== "sma" && (errand.status === "stopped" || errand.status === "failed") && <button className="btn sm gh" disabled={busy} onClick={run(() => loop.errandContinue(errand.id))}>接着做</button>}
              {phone && <button className="btn sm gh" onClick={() => ctx.pip(phone.id)}>看一眼手机</button>}
              {errand.runId && <button className="btn sm gh" onClick={() => ctx.trace(errand.runId!)}>每一步</button>}
              <span className="sp" />
              <span className="dim mono" style={{ fontSize: 11, alignSelf: "center" }}>{steps.length} 步 · ¥{errand.costCny.toFixed(2)}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Loop's messages while doing a task: a question (answers to pick, or just type in the box), a
 * screen only you may handle (接管 / 好了，继续), the result (存成流程?).
 */
function ErrandReply({ ctx, m, msgs, errand, onChange }: { ctx: Ctx; m: MessageView; msgs: MessageView[]; errand?: PhoneTask; onChange: () => void }) {
  const a = m.action!;
  const [busy, setBusy] = useState(false);
  if (!errand) return null;
  // Only the latest message of the task takes answers.
  const latest = [...msgs].reverse().find((x) => x.action?.kind === "errand" && x.action.errandId === errand.id)?.id === m.id;
  const run = (f: () => Promise<unknown>) => async () => {
    setBusy(true);
    try { await f(); onChange(); } catch (e) { ctx.toast(String(e), true); } finally { setBusy(false); }
  };
  if (a.stage === "ask" && latest && errand.status === "asking") {
    return (
      <div className="acts errand-acts">
        {(a.options ?? []).map((o) => <button key={o} className="btn sm" disabled={busy} onClick={run(() => loop.errandAnswer(errand.id, o))}>{o}</button>)}
        <span className="dim" style={{ fontSize: 12, alignSelf: "center" }}>{a.options?.length ? "或者" : ""}直接在下面回复</span>
      </div>
    );
  }
  if (a.stage === "need_you" && latest && errand.status === "need_you") {
    const login = a.askKind === "login";
    return (
      <div className="acts errand-acts">
        <button className="btn sm or" onClick={async () => { try { await loop.takeover(errand.phoneId, true); ctx.pip(errand.phoneId); } catch (e) { ctx.toast(String(e), true); } }}>{login ? "去登录" : "我来处理"}</button>
        <button className="btn sm gh" disabled={busy} onClick={run(() => loop.errandContinue(errand.id))}>好了，继续</button>
        <span className="dim" style={{ fontSize: 12, alignSelf: "center" }}>处理完交还手机，Loop 会接着做</span>
      </div>
    );
  }
  if (a.stage === "done" && errand.mode !== "explore" && errand.mode !== "sma") {
    // `errand.saving` comes from Loop itself, so the card says so also when you left this page
    // while it was writing and came back.
    const saving = busy || errand.saving;
    const save = run(async () => { const k = await loop.errandSaveSkill(errand.id, m.id); ctx.toast(`存好了：「${k.title}」`); ctx.refresh(); });
    // Saved: the button stays, greyed out, saying so (also after the skill was deleted).
    if (errand.skillId && !saving) {
      return (
        <div className="acts errand-acts">
          <button className="btn sm" disabled>✓ 已存成流程「{errand.skillTitle}」</button>
          {errand.skillRemoved && (
            <>
              <span className="dim" style={{ fontSize: 12, alignSelf: "center" }}>这个流程后来删掉了</span>
              <button className="btn sm gh" onClick={save}>重新存</button>
            </>
          )}
        </div>
      );
    }
    if (a.done && !saving) return null;
    return (
      <div className="acts errand-acts">
        <button className="btn sm pri" disabled={saving} onClick={save}>{saving ? "正在写流程…" : "存成流程"}</button>
        <button className="btn sm gh" disabled={saving} onClick={run(() => loop.actionDone(m.id))}>不用</button>
        {saving && <span className="dim" style={{ fontSize: 12, alignSelf: "center" }}>可以先去别的页面，写好了会在这里说</span>}
      </div>
    );
  }
  return null;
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
            <div key={a.id} className="ncard">
              <div className="tx">
                <div className="h"><span className="pd or" />需要你{a.handle ? ` · ${a.handle}` : ""}</div>
                <h4>{a.title}</h4><p>{a.body}</p>
                <div className="acts">{a.phoneId && <button className="btn sm or" onClick={() => ctx.pip(a.phoneId!)}>接管手机</button>}<button className="btn sm gh" onClick={() => ctx.go({ page: "today" })}>去处理</button></div>
              </div>
            </div>
          ))}
          {data.drafts.length > 0 && (
            <div className="ncard" style={{ borderColor: "var(--line2)", background: "var(--panel)" }}>
              <div className="tx">
                <div className="h"><span className="pd or" />{data.drafts.length} 条回复等你确认</div>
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

/** 「Loop 记得你的」: the newest few, how many guesses wait, and the whole list in a sheet. */
function Remembers({ ctx, tick }: { ctx: Ctx; tick: unknown }) {
  const [mine, setMine] = useState<Mem[]>([]);
  const [pending, setPending] = useState(0);
  const [open, setOpen] = useState<null | "user" | "pending">(null);
  const load = () => {
    loop.memories(["user"], ["active"]).then((l) => setMine(l.slice(0, 4))).catch(() => {});
    loop.memories(["user", "loop"], ["pending"]).then((l) => setPending(l.length)).catch(() => {});
  };
  useEffect(load, [tick]);
  return (
    <div className="sec">
      <h5>Loop 记得你的<span style={{ cursor: "pointer" }} onClick={() => setOpen("user")}>全部</span></h5>
      {mine.map((m) => (
        <div key={m.id} className="nx" title={m.text}><span className="tag">{MEM_KIND[m.kind] ?? m.kind}</span><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.text}</span></div>
      ))}
      {mine.length === 0 && <div className="dim" style={{ fontSize: 12 }}>还没有。跟它说「记住…」就行</div>}
      {pending > 0 && <div className="nx" style={{ cursor: "pointer" }} onClick={() => setOpen("pending")}><span className="pd or" /><span>{pending} 条等你确认</span></div>}
      {open && <MemorySheet start={open} toast={ctx.toast} onClose={() => { setOpen(null); load(); }} />}
    </div>
  );
}

function ContextPanel({ ctx, data, tick }: { ctx: Ctx; data: TodayView | null; tick?: unknown }) {
  const [runs, setRuns] = useState<{ at: number; t: string; who: string }[]>([]);
  useEffect(() => {
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    loop.phoneRuns(null, day0.getTime()).then((rs) => {
      setRuns(rs.filter((r) => r.status === "queued" || r.status === "yielded").slice(0, 6).map((r) => ({ at: r.plannedAt ?? 0, t: skillTitle(r.skillId), who: r.handle ?? "" })));
    }).catch(() => {});
  }, [data?.updatedAt]);
  return (
    <div className="cr">
      <Remembers ctx={ctx} tick={`${tick}-${data?.updatedAt}`} />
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

