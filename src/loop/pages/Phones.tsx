import { useEffect, useRef, useState } from "react";
import { hhmm, loop, RunView, skillTitle } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "../ui/Screen";
import { registerStage } from "../ui/stage";
import { TakeoverControls } from "../ui/NavBar";
import { QualityPicker } from "../ui/Quality";
import { ClipButtons, useClipKeys, useDropToPhone } from "../ui/Clip";
import { RemoveSheet, Rename } from "../ui/Manage";

const START_H = 6, END_H = 24;
const KIND = (s: string) => (/publish/.test(s) ? "publish" : /reply/.test(s) ? "reply" : /warmup/.test(s) ? "warmup" : "read");

/** 手机 (UI_SPEC §6): 日程 (timelines, usage) and 设备. */
export function Phones({ ctx, id, tick }: { ctx: Ctx; id?: string; tick: number }) {
  const [tab, setTab] = useState<"sched" | "dev">("sched");
  const [runs, setRuns] = useState<RunView[]>([]);
  const [sel, setSel] = useState<string | undefined>(id);
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  useEffect(() => { loop.phoneRuns(null, day0.getTime()).then(setRuns); }, [tick]);
  useEffect(() => { if (id) setSel(id); }, [id]);
  const cur = sel ?? ctx.phones[0]?.id;
  const span = (END_H - START_H) * 3_600_000;
  const x = (t: number) => Math.max(0, Math.min(100, ((t - day0.getTime() - START_H * 3_600_000) / span) * 100));
  const usage = (pid: string) => {
    const ms = runs.filter((r) => r.phoneId === pid && r.startedAt).reduce((s, r) => s + ((r.endedAt ?? Date.now()) - r.startedAt!), 0);
    return Math.round((ms / span) * 1000) / 10;
  };
  const avg = ctx.phones.length ? Math.round((ctx.phones.reduce((s, p) => s + usage(p.id), 0) / ctx.phones.length) * 10) / 10 : 0;
  const idlest = [...ctx.phones].sort((a, b) => usage(a.id) - usage(b.id))[0];
  return (
    <div className="page">
      <div className="row2" style={{ marginBottom: 16 }}>
        <h1 className="h1" style={{ fontSize: 22 }}>手机</h1>
        <span style={{ flex: 1 }} />
        <div className="seg"><button className={tab === "sched" ? "on" : ""} onClick={() => setTab("sched")}>日程</button><button className={tab === "dev" ? "on" : ""} onClick={() => setTab("dev")}>设备</button></div>
      </div>
      {tab === "sched" ? (
        <>
          <div className="kpis" style={{ marginBottom: 18 }}>
            <div className="card kpi"><div className="v">{avg}%</div><div className="l">平均使用率（06:00–24:00）</div></div>
            <div className="card kpi"><div className="v">{Math.round(((100 - avg) / 100) * (END_H - START_H) * 10) / 10} 小时</div><div className="l">今天每部手机平均还空着</div></div>
            <div className="card kpi"><div className="v">{idlest?.name ?? "—"}</div><div className="l">最空的手机，还能再放 1–2 个号</div></div>
          </div>
          <div className="hours"><span /><div className="ticks">{[6, 9, 12, 15, 18, 21, 24].map((h) => <span key={h}>{String(h).padStart(2, "0")}:00</span>)}</div><span /></div>
          {ctx.phones.map((p, i) => {
            const rs = runs.filter((r) => r.phoneId === p.id);
            const [qf, qt] = [p.quietFrom, p.quietTo].map((s) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; });
            const restBlocks: [number, number][] = qf > qt ? [[0, qt], [qf, 1440]] : [[qf, qt]];
            return (
              <div key={p.id} className="tl" onClick={() => setSel(p.id)} style={{ cursor: "pointer", opacity: cur && cur !== p.id ? 0.7 : 1 }}>
                <div className="row2"><span className="mono dim">{String.fromCharCode(65 + i)}</span><b style={{ fontSize: 13 }}>{p.name}</b><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span></div>
                <div className="track">
                  {restBlocks.map(([a, b], k) => { const l = x(day0.getTime() + a * 60000), r = x(day0.getTime() + b * 60000); return r > l ? <div key={k} className="rest" style={{ left: `${l}%`, width: `${r - l}%` }} /> : null; })}
                  {rs.map((r) => {
                    const s = r.startedAt ?? r.plannedAt ?? Date.now();
                    const e = r.endedAt ?? (r.status === "running" ? Date.now() : s + 120000);
                    const cls = r.status === "queued" || r.status === "yielded" ? "queued" : r.status === "failed" ? "failed" : r.status === "waiting" ? "need" : KIND(r.skillId);
                    return <div key={r.id} className={`blk ${KIND(r.skillId)} ${cls}`} title={`${skillTitle(r.skillId)} ${r.handle ?? ""} ${hhmm(s)}`} style={{ left: `${x(s)}%`, width: `${Math.max(0.4, x(e) - x(s))}%` }} onClick={(ev) => { ev.stopPropagation(); ctx.trace(r.id); }} />;
                  })}
                  <div className="now" style={{ left: `${x(Date.now())}%` }} />
                </div>
                <div className="mono" style={{ textAlign: "right", fontSize: 12 }}>{usage(p.id)}%</div>
              </div>
            );
          })}
          {ctx.phones.length === 0 && <div className="empty-state">还没有手机</div>}
          <button className="addp" style={{ maxWidth: 420 }} onClick={ctx.addPhone}>＋ 添加一部手机<small>USB、WiFi 或云手机的 adb 地址 · 已有 {ctx.phones.length} 部</small></button>
          {cur && (
            <div className="card" style={{ padding: "12px 16px", marginTop: 18 }}>
              <h4 className="h4">{ctx.phones.find((p) => p.id === cur)?.name} 今天的安排</h4>
              <div className="log">
                {runs.filter((r) => r.phoneId === cur).map((r) => (
                  <div key={r.id} className="r" style={{ cursor: "pointer" }} onClick={() => ctx.trace(r.id)}>
                    <span className="mono dim">{hhmm(r.startedAt ?? r.plannedAt)}</span><span>{skillTitle(r.skillId)}</span>
                    <span className="dim">{r.handle} · {r.status === "done" ? "完成" : r.status === "queued" ? "排队" : r.status === "yielded" ? "让路，稍后继续" : r.status === "running" ? "进行中" : r.status === "failed" ? "失败" : r.status}</span>
                    <span className="mono dim2">{r.steps} 步</span>
                  </div>
                ))}
              </div>
              <div className="src">优先级：需要你 › 发布 › 回评论 › 读数据 › 养号 · 同机发布错开 ≥ 20 分钟 · 切换账号间隔 2–5 分钟</div>
            </div>
          )}
        </>
      ) : (
        <Devices ctx={ctx} sel={cur} setSel={setSel} />
      )}
    </div>
  );
}

function Devices({ ctx, sel, setSel }: { ctx: Ctx; sel?: string; setSel: (s: string) => void }) {
  const p = ctx.phones.find((x) => x.id === sel);
  const taken = p ? ctx.taken.includes(p.id) : false;
  const [removing, setRemoving] = useState(false);
  const rename = async (name: string) => {
    try { await loop.renamePhone(p!.id, name); ctx.toast(`已改名为「${name}」`); ctx.refresh(); }
    catch (e) { ctx.toast(String(e), true); throw e; }
  };
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => (p && stage.current ? registerStage(p.id, stage.current) : undefined), [p?.id]);
  useClipKeys(ctx, p?.serial, taken);
  useDropToPhone(ctx, p?.serial, taken, stage);
  return (
    <div className="dev">
      <div className="card" style={{ padding: 8 }}>
        {ctx.phones.map((x, i) => (
          <div key={x.id} className="row2" style={{ padding: "10px 10px", borderRadius: 10, cursor: "pointer", background: x.id === sel ? "var(--panel2)" : "none" }} onClick={() => setSel(x.id)}>
            <span className="mono dim">{String.fromCharCode(65 + i)}</span><b style={{ fontSize: 13 }}>{x.name}</b><span className={`rg ${x.region}`}>{x.region === "cn" ? "国内" : "海外"}</span>
            <span style={{ flex: 1 }} /><span className={`pd ${x.needsYou ? "or" : "ok"}`} />
          </div>
        ))}
        <button className="addp" onClick={ctx.addPhone}>＋ 添加一部手机<small>已有 {ctx.phones.length} 部</small></button>
      </div>
      {p && (
        <>
          <div>
            <div ref={stage} className={`phone ${taken ? "taken" : ""}`} style={{ width: 300 }}><div className="scr"><Screen serial={p.serial} interactive={taken} cloud={p.cloud} quality={p.quality} /></div></div>
            <div className="row2" style={{ marginTop: 10 }}>
              <button className={`btn ${taken ? "pri" : "or"}`} onClick={async () => { await loop.takeover(p.id, !taken); ctx.refresh(); }}>{taken ? "交还给 Loop" : "接管"}</button>
              <button className="btn" onClick={() => ctx.addAccount(p.id)}>＋ 在这部手机上添加账号</button>
            </div>
            <div className="row2" style={{ marginTop: 6 }}>
              {taken && <ClipButtons ctx={ctx} serial={p.serial} phoneId={p.id} />}
            </div>
            <div style={{ marginTop: 6, width: 300 }}>
              {taken && <TakeoverControls serial={p.serial} cloud={p.cloud} />}
            </div>
          </div>
          <div className="card" style={{ padding: "14px 16px", alignSelf: "start" }}>
            <h4 className="h4">设备</h4>
            <div className="log">
              <div className="r"><span className="dim">名称</span><span /><span><Rename value={p.name} save={rename} title="点击改名" /></span><span /></div>
              <div className="r"><span className="dim">区域</span><span /><span>{p.region === "cn" ? "国内" : "海外"}（开机时选定，不能改）</span><span /></div>
              <div className="r"><span className="dim">连接</span><span /><span className="mono">{p.serial}</span><span /></div>
              <div className="r"><span className="dim">时区</span><span /><span>{p.timezone}</span><span /></div>
              <div className="r"><span className="dim">休息</span><span /><span>{p.quietFrom}–{p.quietTo}</span><span /></div>
              <div className="r"><span className="dim">投屏</span><span /><span><QualityPicker ctx={ctx} phone={p} small /></span><span /></div>
              <div className="r"><span className="dim">出口 IP</span><span /><span>{p.exitIp ?? "未检测"}{p.city ? ` · ${p.city}` : ""}</span><span /></div>
              <div className="r"><span className="dim">人设</span><span /><span>{p.persona ?? "—"}</span><span /></div>
              <div className="r"><span className="dim">账号</span><span /><span>{p.accounts.join("、") || "—"}</span><span /></div>
            </div>
            <div className="src">一键新机、更换 IP 只在云手机上提供</div>
            <div className="row2" style={{ marginTop: 12 }}>
              <span style={{ flex: 1 }} />
              <button className="btn sm gh danger" onClick={() => setRemoving(true)}>移除这部手机</button>
            </div>
          </div>
          {removing && (
            <RemoveSheet kind="phone" id={p.id} name={p.name} toast={ctx.toast} onClose={() => setRemoving(false)}
              onDone={() => { const next = ctx.phones.find((x) => x.id !== p.id); if (next) setSel(next.id); ctx.refresh(); }} />
          )}
        </>
      )}
    </div>
  );
}
