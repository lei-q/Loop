import { useEffect, useRef, useState } from "react";
import { type ReplyRule, Assigned, hhmm, JobTask, loop, RunTask, schedText, SkillCard, SkillParam, skillTitle, TRUST } from "../api";
import type { Ctx } from "../LoopApp";
import { workStatus } from "../operations";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";
import { Dropdown } from "./Dropdown";
import { AccountLink } from "./AccountLink";
import type { AccountView } from "../api";
import { RoutineCard } from "../routines/Panel";
import { desktop, GoalPlan } from "./CycleCard";

const day = (t: number) => {
  const d = new Date(t), now = new Date();
  const tm = hhmm(t);
  if (d.toDateString() === now.toDateString()) return `今天 ${tm}`;
  const tmr = new Date(now); tmr.setDate(now.getDate() + 1);
  if (d.toDateString() === tmr.toDateString()) return `明天 ${tm}`;
  const yst = new Date(now); yst.setDate(now.getDate() - 1);
  if (d.toDateString() === yst.toDateString()) return `昨天 ${tm}`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${tm}`;
};
const local = (t: number) => { const d = new Date(t - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
const trustable = (id: string) => /reply_comments|publish|warmup/.test(id);

/** When: 现在 / 几分钟后 / 几小时后 / 明早 / 指定时间. Returns unix ms. */
function WhenPicker({ label, onPick, now = false }: { label: string; onPick: (at: number) => void; now?: boolean }) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(() => local(Date.now() + 3_600_000));
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [open]);
  const morning = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); return d.getTime(); };
  const opts: [string, () => number][] = [
    ...(now ? [["现在", () => Date.now()] as [string, () => number]] : []),
    ["10 分钟后", () => Date.now() + 10 * 60000], ["30 分钟后", () => Date.now() + 30 * 60000],
    ["1 小时后", () => Date.now() + 3_600_000], ["3 小时后", () => Date.now() + 3 * 3_600_000], ["明早 8 点", morning],
  ];
  const pick = (at: number) => { setOpen(false); onPick(at); };
  return (
    <span className="whenp" ref={box}>
      <button className="btn sm gh" onClick={() => setOpen(!open)}>{label} <Icon name={open ? "chevronUp" : "chevronDown"} size={14} /></button>
      {open && (
        <div className="whenp-pop">
          {opts.map(([l, f]) => <button key={l} className="whenp-it" onClick={() => pick(f())}>{l}</button>)}
          <div className="whenp-c">
            <input type="datetime-local" value={custom} min={local(Date.now())} onChange={(e) => setCustom(e.target.value)} />
            <button className="btn sm pri" onClick={() => { const t = new Date(custom).getTime(); if (!isNaN(t)) pick(t); }}>确定</button>
          </div>
        </div>
      )}
    </span>
  );
}

/** Edit a 节奏: every N min/h, at fixed times, or only when asked; plus random spread. */
export function ScheduleSheet({ job, onSave, onClose }: { job: JobTask; onSave: (s: string) => Promise<void>; onClose: () => void }) {
  const cur = job.schedule.trim();
  const [jit0] = [cur.match(/ jitter (\d+)m/)?.[1] ?? cur.match(/ jitter (\d+)h/)?.[1] ?? ""];
  const [mode, setMode] = useState<"every" | "at" | "manual">(cur.startsWith("every") ? "every" : cur.startsWith("at") ? "at" : "manual");
  const ev = cur.match(/^every (\d+)([mh])/);
  const [n, setN] = useState(ev?.[1] ?? "2");
  const [unit, setUnit] = useState<"m" | "h">((ev?.[2] as "m" | "h") ?? "h");
  const [times, setTimes] = useState(cur.startsWith("at ") ? cur.slice(3).replace(/ jitter .*/, "").split(",").map((x) => x.trim()).join("、") : "09:00、20:00");
  const [jit, setJit] = useState(jit0 || "10");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const build = () => {
    if (mode === "manual") return "manual";
    const j = Number(jit) > 0 ? ` jitter ${Number(jit)}m` : "";
    if (mode === "every") return `every ${Math.max(1, Number(n) || 1)}${unit}${j}`;
    const ts = times.split(/[、,，\s]+/).map((x) => x.trim()).filter(Boolean).map((x) => (/^\d{1,2}$/.test(x) ? `${x.padStart(2, "0")}:00` : x.padStart(5, "0")));
    return `at ${ts.join(",")}${j}`;
  };
  const save = async () => {
    setBusy(true); setErr(null);
    try { await onSave(build()); onClose(); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet icon="⏱" title={`${skillTitle(job.skillId)} 的节奏`} sub={job.handle} width={520} onClose={onClose}
      foot={<><span className="nt">现在：{schedText(cur)}</span><span className="sp" /><button className="btn gh" onClick={onClose}>取消</button><button className="btn pri" disabled={busy} onClick={save}>保存</button></>}>
      <div className="form">
        <div className="seg" style={{ width: "fit-content" }}>
          <button className={mode === "every" ? "on" : ""} onClick={() => setMode("every")}>每隔一段时间</button>
          <button className={mode === "at" ? "on" : ""} onClick={() => setMode("at")}>每天定时</button>
          <button className={mode === "manual" ? "on" : ""} onClick={() => setMode("manual")}>只在交代时做</button>
        </div>
        {mode === "every" && (
          <div className="row2">每隔<input type="number" min={1} value={n} onChange={(e) => setN(e.target.value)} style={{ width: 80 }} />
            <div className="seg"><button className={unit === "m" ? "on" : ""} onClick={() => setUnit("m")}>分钟</button><button className={unit === "h" ? "on" : ""} onClick={() => setUnit("h")}>小时</button></div>做一次</div>
        )}
        {mode === "at" && <label>每天几点（用顿号或逗号分开，按手机当地时间）<input value={times} onChange={(e) => setTimes(e.target.value)} placeholder="09:00、20:00" /></label>}
        {mode !== "manual" && <div className="row2">随机错开<input type="number" min={0} max={120} value={jit} onChange={(e) => setJit(e.target.value)} style={{ width: 80 }} />分钟<span className="dim" style={{ fontSize: 12 }}>像真人一样，每次时间不完全一样</span></div>}
        {mode === "manual" && <div className="dim" style={{ fontSize: 12.5 }}>不再自动做，只有你点「现在跑一次」或「排一次」时才做。</div>}
        {err && <div className="down" style={{ fontSize: 12.5 }}>{err}</div>}
      </div>
    </Sheet>
  );
}

const KIND_HINT: Record<SkillParam["type"], string> = { text: "", list: "几个用顿号隔开", bool: "填 是 或 否", number: "填数字" };

/** 现在跑一次 a saved skill: say what it takes this time (only asked when it takes something). */
function RunNowSheet({ skill, onRun, onClose }: { skill: SkillCard; onRun: (params: Record<string, string>) => Promise<void>; onClose: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(skill.params.map((p) => [p.name, p.example ?? p.default ?? ""])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const missing = skill.params.filter((p) => p.required && !p.default && !(vals[p.name] ?? "").trim());
  const go = async () => {
    setBusy(true); setErr(null);
    try { await onRun(Object.fromEntries(Object.entries(vals).filter(([, v]) => v.trim()))); onClose(); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet icon="▶" title={`跑一次「${skill.title}」`} sub="这次要用的值（上次的值已经填好了）" width={520} onClose={onClose}
      foot={<><span className="sp" /><button className="btn gh" onClick={onClose}>取消</button><button className="btn pri" disabled={busy || missing.length > 0} onClick={go}>开始</button></>}>
      <div className="form">
        {skill.params.map((p) => (
          <label key={p.name}>{p.title || p.name}{!p.required || p.default ? <small className="dim"> 可不填{p.default ? `，不填就是 ${p.default}` : ""}</small> : null}
            <input value={vals[p.name] ?? ""} onChange={(e) => setVals({ ...vals, [p.name]: e.target.value })} placeholder={KIND_HINT[p.type]} />
          </label>
        ))}
        {err && <div className="down" style={{ fontSize: 12.5 }}>{err}</div>}
      </div>
    </Sheet>
  );
}

/**
 * 我存的流程: what you saved from a finished 交代一件事 or demonstrated. Run one right now (on this
 * phone, or the account's), give it to an account on a rhythm, or delete it. Shown on both the
 * account's and the phone's 交代的事.
 */
function MySkills({ ctx, skills, given, accountId, phoneId, onChange }: { ctx: Ctx; skills: SkillCard[]; /** skills this account already has as a 日常 */ given: string[]; accountId?: string; phoneId?: string; onChange: () => void }) {
  const [running, setRunning] = useState<SkillCard | null>(null);
  const [deleting, setDeleting] = useState<SkillCard | null>(null);
  const mine = skills.filter((k) => k.id.startsWith("mine."));
  // Where it runs: this phone, or the account's.
  const [where, setWhere] = useState<string>(phoneId ?? "");
  useEffect(() => { if (phoneId) setWhere(phoneId); else if (accountId) loop.accounts().then((l) => setWhere(l.find((x) => x.id === accountId)?.phoneId ?? "")).catch(() => {}); }, [accountId, phoneId]);
  const start = async (k: SkillCard, params: Record<string, string>) => {
    await loop.runSkillNow(k.id, where, accountId ?? null, params);
    ctx.toast(`「${k.title}」开始了 · 手机正忙时排在下一个`);
    onChange(); ctx.refresh();
  };
  if (mine.length === 0) return null;
  return (
    <div className="asg-s">
      <div className="asg-h"><b>我存的流程</b><span className="dim">从做完的事里存下来的、你示范的</span></div>
      {mine.map((k) => {
        const rate = k.runs30d ? Math.round((k.ok30d / k.runs30d) * 100) : null;
        return (
          <div key={k.id} className="jb">
            <div className="jb-h">
              <b>{k.title}</b>
              {k.params.length > 0 && <span className="dim" style={{ fontSize: 12 }}> · 要填：{k.params.map((p) => p.title || p.name).join("、")}</span>}
              <span style={{ flex: 1 }} />
              <span className="dim" style={{ fontSize: 11.5 }}>30 天 {k.runs30d} 次{rate != null ? ` · 成功 ${rate}%` : ""}{k.accounts.length ? ` · 已交给 ${k.accounts.join("、")}` : ""}</span>
            </div>
            <div className="jb-a">
              <button className="btn sm" disabled={!where} onClick={() => (k.params.length ? setRunning(k) : start(k, {}).catch((e) => ctx.toast(String(e), true)))}>{where ? "现在跑一次" : "先选一部手机"}</button>
              {accountId && !given.includes(k.id) && <button className="btn sm gh" onClick={async () => { try { await loop.assign(accountId, k.id, "manual", null, {}, false); ctx.toast(`已添加「${k.title}」，可在「日常托管」设置时间`); onChange(); ctx.refresh(); } catch (e) { ctx.toast(String(e), true); } }}>交给这个号定时做</button>}
              <button className="btn sm gh danger" onClick={() => setDeleting(k)}>删除</button>
            </div>
          </div>
        );
      })}
      {running && <RunNowSheet skill={running} onClose={() => setRunning(null)} onRun={(p) => start(running, p)} />}
      {deleting && (
        <Sheet icon="⊖" title={`删除流程「${deleting.title}」？`} width={460} onClose={() => setDeleting(null)}
          foot={<><span className="sp" /><button className="btn gh" onClick={() => setDeleting(null)}>取消</button>
            <button className="btn rd" onClick={async () => {
              const k = deleting; setDeleting(null);
              try { const d = await loop.deleteSkill(k.id); ctx.toast(`已删除「${k.title}」${d.jobs ? ` · 一并删了 ${d.jobs} 个日常` : ""}`); onChange(); ctx.refresh(); } catch (e) { ctx.toast(String(e), true); }
            }}>删除</button></>}>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.7 }}>
            以后不能再用它了{deleting.accounts.length ? `，已经交给 ${deleting.accounts.join("、")} 的日常也会一起删掉` : ""}，排着没跑的会取消。做过的记录还在。
            想再用，在对话里重新交代一次、再存成流程就行。
          </p>
        </Sheet>
      )}
    </div>
  );
}

/**
 * 交代给它的事 for one account (`account`) or for every account on a phone (`phoneId`):
 * what is going and waiting (暂停 / 继续 / 延后 / 现在做 / 取消), 排一次, and the 日常 it was
 * given (节奏, 暂停 / 恢复, 现在跑一次, 交给它到什么程度, 删除). Accounts Loop paused after
 * repeated failures can be resumed here.
 */
export function AssignedPanel({ ctx, account, phoneId, tick }: { ctx: Ctx; account?: AccountView; phoneId?: string; tick?: number }) {
  const accountId = account?.id;
  const [a, setA] = useState<Assigned | null>(null);
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [editing, setEditing] = useState<JobTask | null>(null);
  const [rulesJob, setRulesJob] = useState<JobTask | null>(null);
  const [deleting, setDeleting] = useState<JobTask | null>(null);
  const [planSkill, setPlanSkill] = useState("");
  const [planAcct, setPlanAcct] = useState(accountId ?? "");
  const [accts, setAccts] = useState<{ id: string; handle: string }[]>([]);
  const load = () => loop.assigned(accountId ?? null, phoneId ?? null).then(setA).catch((e) => ctx.toast(String(e), true));
  useEffect(() => { load(); }, [accountId, phoneId, tick]);
  const reloadSkills = () => loop.skills("").then((s) => { setSkills(s); setPlanSkill((p) => (s.some((x) => x.id === p) ? p : s.find((x) => !/publish/.test(x.id))?.id || "")); }).catch(() => {});
  useEffect(() => { reloadSkills(); }, [tick]);
  useEffect(() => {
    if (accountId) { setPlanAcct(accountId); return; }
    loop.accounts().then((l) => { const mine = l.filter((x) => x.phoneId === phoneId); setAccts(mine); setPlanAcct((p) => p || mine[0]?.id || ""); }).catch(() => {});
  }, [accountId, phoneId]);
  const act = async (f: () => Promise<unknown>, ok: string) => {
    try { await f(); ctx.toast(ok); load(); ctx.refresh(); } catch (e) { ctx.toast(String(e), true); }
  };
  if (!a) return <div className="dim" style={{ padding: 8 }}>…</div>;
  const scopeShowsWho = !accountId;
  const runRow = (r: RunTask) => {
    const when = r.status === "running" ? `${r.startedAt ? hhmm(r.startedAt) : ""} 开始` : r.plannedAt ? day(r.plannedAt) : "";
    const st = workStatus({...r,blocked:null});
    return (
      <div key={r.id} className={`tk ${r.status} ${r.held ? "held" : ""} ${r.blocked ? "blk" : ""}`}>
        <span className="tk-t mono">{when}</span>
        <div className="tk-m">
          <div><b>{skillTitle(r.skillId)}</b>{scopeShowsWho && r.handle ? <span className="dim"> · <AccountLink ctx={ctx} id={r.accountId} label={r.handle}/></span> : null}{r.manual && <span className="tag" style={{ marginLeft: 6 }}>手动</span>}{!r.jobId && !r.manual && <span className="tag" style={{ marginLeft: 6 }}>排了一次</span>}</div>
          {r.blocked && <div className="tk-why">{r.blocked}</div>}
        </div>
        <span className={`st ${r.status === "running" ? "ok" : r.held || r.blocked ? "need" : "new"}`}>{st}</span>
        <div className="tk-a">
          {r.status === "running" && <button className="btn sm gh" onClick={() => ctx.trace(r.id)}>看每一步</button>}
          {(r.status === "queued" || r.status === "yielded") && (
            <>
              {r.held
                ? <button className="btn sm gh" onClick={() => act(() => loop.holdRun(r.id, false), "已继续")}>继续本次</button>
                : <button className="btn sm gh" onClick={() => act(() => loop.holdRun(r.id, true), "本次已暂停，后续安排不变")}>暂停本次</button>}
              <WhenPicker label="延后" onPick={(t) => act(() => loop.delayRun(r.id, t), `已延后到 ${day(t)}`)} now />
            </>
          )}
          {r.status !== "running" && <button className="btn sm gh danger" onClick={() => act(() => loop.cancelRun(r.id), "已取消")}>取消</button>}
        </div>
      </div>
    );
  };
  const jobRow = (j: JobTask, managed = false) => {
    const trustLabel = (t:string)=>j.skillId==="xhs.reply_comments" && t==="auto" ? "仅匹配时自动发" : TRUST[t];
    const rate = j.runs30d ? Math.round((j.ok30d / j.runs30d) * 100) : null;
    return (
      <div key={j.id} className={`jb ${j.enabled ? "" : "off"}`}>
        <div className="jb-h">
          {!managed && <>
            <b>{skillTitle(j.skillId)}</b>{scopeShowsWho && <span className="dim"> · <AccountLink ctx={ctx} id={j.accountId} label={j.handle}/></span>}
            <button className="jb-s" title="改节奏" onClick={() => setEditing(j)}>{schedText(j.schedule)} <Icon name="edit" size={13}/></button>
            {!j.enabled && <span className="st need">已暂停</span>}
            <span style={{ flex: 1 }} />
          </>}
          <span className="dim" style={{ fontSize: 11.5 }}>30 天 {j.runs30d} 次{rate != null ? ` · 成功 ${rate}%` : ""}{j.enabled && j.schedule !== "manual" && j.nextAt ? ` · 下次 ${day(j.nextAt)}` : ""}</span>
        </div>
        <div className="jb-a">
          {managed && <button className="btn sm" onClick={() => setEditing(j)}>调整时间</button>}
          <button className="btn sm" onClick={() => act(() => loop.runJob(j.id), `${skillTitle(j.skillId)} 已排队`)}>现在跑一次</button>
          {j.enabled
            ? <button className="btn sm gh" onClick={() => act(() => loop.setJobEnabled(j.id, false), "已暂停这件日常 · 排着的也一起撤了")}>暂停此项</button>
            : <button className="btn sm gh" onClick={() => act(() => loop.setJobEnabled(j.id, true), "已恢复")}>恢复此项</button>}
          <button className="btn sm gh danger" onClick={() => setDeleting(j)}>删除</button>
          {j.skillId==="xhs.reply_comments" && <button className="btn sm" onClick={()=>setRulesJob(j)}>自动回复规则 · {j.replyRules?.length ?? 0}</button>}
          {trustable(j.skillId) && (
            <div className="ladder sm">
              {(["confirm", "sample", "auto"] as const).map((t) => (
                <button key={t} className={j.trust === t ? `on ${t}` : ""} onClick={() => act(() => loop.setTrust(j.id, t), `已改成「${trustLabel(t)}」`)}>{trustLabel(t)}</button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };
  const plannable = skills.filter((s) => !/publish/.test(s.id));
  const taskList = <div className="asg-s">
    <div className="asg-h"><b>日常托管</b><span style={{ flex: 1 }} /><button className="btn sm gh" onClick={() => ctx.openChat({key:"work:"+(accountId||phoneId),accountId,title:"安排工作",evidence:account?.handle ?? ctx.phones.find(x=>x.id===phoneId)?.name ?? ""})}>讨论工作安排</button></div>
    {a.jobs.map(j => jobRow(j))}
    {a.jobs.length === 0 && <div className="dim asg-e">还没有交代日常</div>}
    {account && <GoalPlan account={account} board={ctx.today?.cycle} actions={desktop(ctx)}/>}
  </div>;
  return (
    <div className="asg">
      {rulesJob && <ReplyRulesEditor ctx={ctx} job={rulesJob} onClose={()=>setRulesJob(null)} onSaved={()=>{load();ctx.refresh()}}/>}
      {!accountId && a.paused.map((p) => (
        <div key={p.id} className="asg-paused">
          <span><Icon name="clock" size={16}/></span>
          <div style={{ flex: 1 }}><b><AccountLink ctx={ctx} id={p.id} label={p.handle}/> 已暂停</b><div className="dim">{p.note || "连续失败，Loop 暂停了这个号"} · 它的事都在等着，不会自动做</div></div>
          <button className="btn sm pri" onClick={() => act(() => loop.resumeAccount(p.id), `${p.handle} 已恢复 · 排着的事会接着做`)}>恢复这个号</button>
        </div>
      ))}

      {account && (ctx.installed.includes("ops")
        ? <RoutineCard ctx={ctx} account={account} tasks={a.jobs} renderJob={jobRow} fallback={taskList}/>
        : taskList)}

      <div className="asg-s">
        <div className="asg-h"><b>接下来要做的</b><span className="dim">{a.upcoming.length ? `${a.upcoming.length} 件` : ""}</span></div>
        {a.upcoming.map(runRow)}
        {a.upcoming.length === 0 && <div className="dim asg-e">现在没有排着的事</div>}
        <div className="asg-plan">
          <span className="dim">排一次</span>
          {!accountId && (
            <Dropdown size="sm" value={planAcct} onChange={setPlanAcct} placeholder="哪个号" items={accts.map((x) => ({ value: x.id, label: x.handle }))} />
          )}
          <Dropdown size="sm" value={planSkill} onChange={setPlanSkill} placeholder="做什么" items={plannable.map((s) => ({ value: s.id, label: s.title }))} />
          <WhenPicker label="什么时候" now onPick={(t) => planAcct && planSkill
            ? act(() => loop.planRun(planAcct, planSkill, t), t <= Date.now() + 60000 ? `${skillTitle(planSkill)} 马上开始` : `已排在 ${day(t)}`)
            : ctx.toast(planAcct ? "先选一件事" : "这部手机上还没有账号", true)} />
        </div>
      </div>

      <MySkills ctx={ctx} skills={skills} given={a.jobs.map((j) => j.skillId)} accountId={accountId} phoneId={phoneId} onChange={() => { load(); reloadSkills(); }} />

      {!account && taskList}

      {editing && <ScheduleSheet job={editing} onClose={() => setEditing(null)} onSave={async (s) => { await loop.setJobSchedule(editing.id, s); ctx.toast(`节奏改成「${schedText(s)}」`); load(); ctx.refresh(); }} />}
      {deleting && (
        <Sheet icon="⊖" title={`删除「${skillTitle(deleting.skillId)}」这件日常？`} sub={deleting.handle} width={460} onClose={() => setDeleting(null)}
          foot={<><span className="sp" /><button className="btn gh" onClick={() => setDeleting(null)}>取消</button>
            <button className="btn rd" onClick={() => { const j = deleting; setDeleting(null); act(() => loop.deleteJob(j.id), "已删除"); }}>删除</button></>}>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.7 }}>不再按节奏做这件事，排着的也一起撤掉。做过的记录还在。想暂时不做，可以用「暂停此项」。</p>
        </Sheet>
      )}
    </div>
  );
}


export function ReplyRulesEditor({ctx,job,onClose,onSaved,seed}:{
  ctx:Ctx; job:JobTask; onClose:()=>void; onSaved:()=>void; seed?:ReplyRule
}) {
  const blank = {questions:[""],answer:""};
  const [rows,setRows]=useState<ReplyRule[]>(()=>{
    const rules=job.replyRules??[];
    if(!seed) return rules.length ? rules : [blank];
    const key=(q:string)=>q.trim().replace(/[？?!！。]+$/u,"").trimEnd().toLowerCase();
    const match=rules.find(r=>r.questions.some(q=>key(q)===key(seed.questions[0])));
    return [...rules.filter(r=>r!==match),match??seed];
  });
  const [busy,setBusy]=useState(false);
  const update=(i:number,patch:Partial<ReplyRule>)=>setRows(rs=>rs.map((r,k)=>k===i?{...r,...patch}:r));
  const save=async()=>{
    const rules=rows.map(r=>({questions:r.questions.map(q=>q.trim()).filter(Boolean),answer:r.answer.trim()}));
    if(rules.some(r=>!r.questions.length||!r.answer)) return ctx.toast("请补全问法和回复，或移除空白规则",true);
    setBusy(true);
    try {
      await loop.setReplyRules(job.id,rules);
      ctx.toast("已保存规则，下次巡检生效");
      onSaved(); onClose();
    } catch(e) {ctx.toast(String(e),true);setBusy(false)}
  };
  return <Sheet icon="✎" title={job.handle+" · 自动回复规则"} width={560} onClose={onClose}
    sub="仅用于这个账号所有笔记下的直接评论。不同问法每行一个，忽略末尾问号、句号和感叹号。"
    foot={<><button className="btn" onClick={onClose}>取消</button>
      <button className="btn pri" disabled={busy} onClick={save}>保存规则</button></>}>
    <div className="reply-rules">
      <p>{job.trust==="confirm"?"当前每条先给你看。要启用自动发送，请在账号「执行 → 回评论」选择「仅匹配时自动发」。":job.trust==="sample"?"匹配后抽查 20%，其余自动发送。":"匹配后按固定原文自动发送。"} 未匹配、涉及风险或缺少笔记信息的评论交给你判断。保存规则不会发送当前草稿。</p>
      {rows.map((r,i)=><fieldset key={i} disabled={busy}>
        <legend>问答 {i+1}</legend>
        <label>完整问法<textarea autoFocus={!!seed && i===rows.length-1} rows={3} value={r.questions.join("\n")}
          placeholder={"怎么买\n在哪里拍\n这套衣服怎么买呀"} onChange={e=>update(i,{questions:e.target.value.split("\n")})}/></label>
        <label>固定回复<textarea rows={2} value={r.answer} placeholder="填写已确认、适用于所有笔记的答案" onChange={e=>update(i,{answer:e.target.value})}/></label>
        <button className="btn sm gh danger" onClick={()=>setRows(rs=>rs.filter((_,k)=>k!==i))}>移除这条规则</button>
      </fieldset>)}
      <button className="btn sm" disabled={busy} onClick={()=>setRows(rs=>[...rs,blank])}>＋ 添加问答</button>
    </div>
  </Sheet>
}
