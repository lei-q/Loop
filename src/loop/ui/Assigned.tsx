import { useEffect, useRef, useState } from "react";
import { Assigned, hhmm, JobTask, loop, RunTask, schedText, SkillCard, skillTitle, TRUST } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";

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
const STATUS: Record<string, string> = { running: "正在做", waiting: "等你", queued: "排队中", yielded: "让路，稍后继续" };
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
      <button className="btn sm gh" onClick={() => setOpen(!open)}>{label} ▾</button>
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
function ScheduleSheet({ job, onSave, onClose }: { job: JobTask; onSave: (s: string) => Promise<void>; onClose: () => void }) {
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

/**
 * 交代给它的事 for one account (`accountId`) or for every account on a phone (`phoneId`):
 * what is going and waiting (暂停 / 继续 / 延后 / 现在做 / 取消), 排一次, and the 日常 it was
 * given (节奏, 暂停 / 恢复, 现在跑一次, 交给它到什么程度, 删除). Accounts Loop paused after
 * repeated failures can be resumed here.
 */
export function AssignedPanel({ ctx, accountId, phoneId, tick }: { ctx: Ctx; accountId?: string; phoneId?: string; tick?: number }) {
  const [a, setA] = useState<Assigned | null>(null);
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [editing, setEditing] = useState<JobTask | null>(null);
  const [deleting, setDeleting] = useState<JobTask | null>(null);
  const [planSkill, setPlanSkill] = useState("");
  const [planAcct, setPlanAcct] = useState(accountId ?? "");
  const [accts, setAccts] = useState<{ id: string; handle: string }[]>([]);
  const load = () => loop.assigned(accountId ?? null, phoneId ?? null).then(setA).catch((e) => ctx.toast(String(e), true));
  useEffect(() => { load(); }, [accountId, phoneId, tick]);
  useEffect(() => { loop.skills("ops").then((s) => { setSkills(s); setPlanSkill((p) => p || s.find((x) => !/publish/.test(x.id))?.id || ""); }).catch(() => {}); }, []);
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
    const st = r.held ? "已暂停" : STATUS[r.status] ?? r.status;
    return (
      <div key={r.id} className={`tk ${r.status} ${r.held ? "held" : ""} ${r.blocked ? "blk" : ""}`}>
        <span className="tk-t mono">{when}</span>
        <div className="tk-m">
          <div><b>{skillTitle(r.skillId)}</b>{scopeShowsWho && r.handle ? <span className="dim"> · {r.handle}</span> : null}{r.manual && <span className="tag" style={{ marginLeft: 6 }}>手动</span>}{!r.jobId && !r.manual && <span className="tag" style={{ marginLeft: 6 }}>排了一次</span>}</div>
          {r.blocked && <div className="tk-why">{r.blocked}</div>}
        </div>
        <span className={`st ${r.status === "running" ? "ok" : r.held || r.blocked ? "need" : "new"}`}>{st}</span>
        <div className="tk-a">
          {r.status === "running" && <button className="btn sm gh" onClick={() => ctx.trace(r.id)}>看每一步</button>}
          {(r.status === "queued" || r.status === "yielded") && (
            <>
              {r.held
                ? <button className="btn sm gh" onClick={() => act(() => loop.holdRun(r.id, false), "已继续")}>继续</button>
                : <button className="btn sm gh" onClick={() => act(() => loop.holdRun(r.id, true), "已暂停 · 它会一直等着，直到你点继续")}>暂停</button>}
              <WhenPicker label="延后" onPick={(t) => act(() => loop.delayRun(r.id, t), `已延后到 ${day(t)}`)} now />
            </>
          )}
          {r.status !== "running" && <button className="btn sm gh danger" onClick={() => act(() => loop.cancelRun(r.id), "已取消")}>取消</button>}
        </div>
      </div>
    );
  };
  const jobRow = (j: JobTask) => {
    const rate = j.runs30d ? Math.round((j.ok30d / j.runs30d) * 100) : null;
    return (
      <div key={j.id} className={`jb ${j.enabled ? "" : "off"}`}>
        <div className="jb-h">
          <b>{skillTitle(j.skillId)}</b>{scopeShowsWho && <span className="dim"> · {j.handle}</span>}
          <button className="jb-s" title="改节奏" onClick={() => setEditing(j)}>{schedText(j.schedule)} ✎</button>
          {!j.enabled && <span className="st need">已暂停</span>}
          <span style={{ flex: 1 }} />
          <span className="dim" style={{ fontSize: 11.5 }}>30 天 {j.runs30d} 次{rate != null ? ` · 成功 ${rate}%` : ""}{j.enabled && j.nextAt ? ` · 下次 ${day(j.nextAt)}` : ""}</span>
        </div>
        <div className="jb-a">
          <button className="btn sm" onClick={() => act(() => loop.runJob(j.id), `${skillTitle(j.skillId)} 马上开始 · 手机正忙时排在下一个`)}>现在跑一次</button>
          {j.enabled
            ? <button className="btn sm gh" onClick={() => act(() => loop.setJobEnabled(j.id, false), "已暂停这件日常 · 排着的也一起撤了")}>暂停</button>
            : <button className="btn sm gh" onClick={() => act(() => loop.setJobEnabled(j.id, true), "已恢复")}>恢复</button>}
          <button className="btn sm gh danger" onClick={() => setDeleting(j)}>删除</button>
          {trustable(j.skillId) && (
            <div className="ladder sm">
              {(["confirm", "sample", "auto"] as const).map((t) => (
                <button key={t} className={j.trust === t ? `on ${t}` : ""} onClick={() => act(() => loop.setTrust(j.id, t), `已改成「${TRUST[t]}」`)}>{TRUST[t]}</button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };
  const plannable = skills.filter((s) => !/publish/.test(s.id));
  return (
    <div className="asg">
      {a.paused.map((p) => (
        <div key={p.id} className="asg-paused">
          <span>⏸</span>
          <div style={{ flex: 1 }}><b>{p.handle} 已暂停</b><div className="dim">{p.note || "连续失败，Loop 暂停了这个号"} · 它的事都在等着，不会自动做</div></div>
          <button className="btn sm pri" onClick={() => act(() => loop.resumeAccount(p.id), `${p.handle} 已恢复 · 排着的事会接着做`)}>恢复这个号</button>
        </div>
      ))}

      <div className="asg-s">
        <div className="asg-h"><b>接下来要做的</b><span className="dim">{a.upcoming.length ? `${a.upcoming.length} 件` : ""}</span></div>
        {a.upcoming.map(runRow)}
        {a.upcoming.length === 0 && <div className="dim asg-e">现在没有排着的事</div>}
        <div className="asg-plan">
          <span className="dim">排一次</span>
          {!accountId && (
            <select value={planAcct} onChange={(e) => setPlanAcct(e.target.value)}>
              {accts.map((x) => <option key={x.id} value={x.id}>{x.handle}</option>)}
            </select>
          )}
          <select value={planSkill} onChange={(e) => setPlanSkill(e.target.value)}>
            {plannable.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </select>
          <WhenPicker label="什么时候" now onPick={(t) => planAcct && planSkill
            ? act(() => loop.planRun(planAcct, planSkill, t), t <= Date.now() + 60000 ? `${skillTitle(planSkill)} 马上开始` : `已排在 ${day(t)}`)
            : ctx.toast(planAcct ? "先选一件事" : "这部手机上还没有账号", true)} />
        </div>
      </div>

      <div className="asg-s">
        <div className="asg-h"><b>交代的日常</b><span className="dim">按节奏自动做</span><span style={{ flex: 1 }} /><button className="btn sm gh" onClick={() => ctx.newTask()}>＋ 交代一件事</button></div>
        {a.jobs.map(jobRow)}
        {a.jobs.length === 0 && <div className="dim asg-e">还没有交代日常</div>}
      </div>

      {editing && <ScheduleSheet job={editing} onClose={() => setEditing(null)} onSave={async (s) => { await loop.setJobSchedule(editing.id, s); ctx.toast(`节奏改成「${schedText(s)}」`); load(); }} />}
      {deleting && (
        <Sheet icon="⊖" title={`删除「${skillTitle(deleting.skillId)}」这件日常？`} sub={deleting.handle} width={460} onClose={() => setDeleting(null)}
          foot={<><span className="sp" /><button className="btn gh" onClick={() => setDeleting(null)}>取消</button>
            <button className="btn rd" onClick={() => { const j = deleting; setDeleting(null); act(() => loop.deleteJob(j.id), "已删除"); }}>删除</button></>}>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.7 }}>不再按节奏做这件事，排着的也一起撤掉。做过的记录还在。想暂时不做，可以用「暂停」。</p>
        </Sheet>
      )}
    </div>
  );
}
