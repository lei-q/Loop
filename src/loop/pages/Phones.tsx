import { useTeach } from "../ui/Teach";
import { Compatibility } from "../ui/Compatibility";
import platforms from "../platforms.json";
import { platformName, AppIcon } from "../ui/Platform";
import { useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { AccountView, DeviceInfo, hhmm, loop, PhoneApp, PhoneView, RunView, skillTitle, type Assigned } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "../ui/Screen";
import { registerStage } from "../ui/stage";
import { TakeoverControls } from "../ui/NavBar";
import { QualityPicker } from "../ui/Quality";
import { PhoneTools, useClipKeys, useIdleRelease } from "../ui/Clip";
import { I, Ico, Icon } from "../ui/icons";
import { RemoveSheet, Rename } from "../ui/Manage";
import { AppDiagnosis } from "../ui/Diagnose";
import { TextWatch } from "../ui/TextWatch";
import { SpeechPanel } from "../ui/SpeechPanel";
import { getTransport, tauriTransport } from "../transport";
import { HealthPanel, blocked, linkLabel } from "../ui/DeviceHealth";
import { fsize } from "../ui/Files";
import { Sheet } from "../ui/Sheet";
import { select } from "./chatStore";
import { when, workStatus } from "../operations";

const START_H = 6, END_H = 24, SPAN_H = END_H - START_H;
const H = 3_600_000;
const letter = (i: number) => String.fromCharCode(65 + i);
const RG = (r: string) => (r === "cn" ? "国内" : "海外");

/** Run → 原型的几类 (UI_SPEC §1): 发布 / 日常 / 养号 / 需要你 (+ 排队、失败). */
type Kind = "pub" | "rec" | "grow" | "need";
const kindOf = (r: RunView): Kind => (r.status === "waiting" ? "need" : /publish/.test(r.skillId) ? "pub" : /warmup/.test(r.skillId) ? "grow" : "rec");
const KIND_NAME: Record<Kind, string> = { pub: "发布", rec: "日常", grow: "养号", need: "需要你" };

/** Minutes east of UTC for an IANA zone right now (the computer's when unknown). */
function tzOffset(tz: string): number {
  try {
    const now = new Date();
    const s = now.toLocaleString("en-US", { timeZone: tz, hour12: false });
    return Math.round((Date.parse(s) - Date.parse(now.toLocaleString("en-US", { timeZone: "UTC", hour12: false }))) / 60000);
  } catch {
    return -new Date().getTimezoneOffset();
  }
}
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return (h || 0) * 60 + (m || 0); };
const fmtH = (ms: number) => { const h = ms / H; return h >= 10 ? `${Math.round(h)} 小时` : `${Math.round(h * 10) / 10} 小时`; };

/** The phone's rest window (its own time zone) in the computer's local minutes of the day. */
function restBlocks(p: PhoneView): [number, number][] {
  const shift = (p.timezoneOffsetMin ?? tzOffset(p.timezone)) + new Date().getTimezoneOffset();
  const norm = (m: number) => (((m - shift) % 1440) + 1440) % 1440;
  const a = norm(hm(p.quietFrom)), b = norm(hm(p.quietTo));
  return a > b ? [[0, b], [a, 1440]] : [[a, b]];
}

/** Today 06:00–24:00 for one phone: work (runs), rest (quiet hours) and what's left. */
function usage(p: PhoneView, runs: RunView[], day0: number) {
  const lo = day0 + START_H * H, hi = day0 + END_H * H;
  const clip = (s: number, e: number) => Math.max(0, Math.min(e, hi) - Math.max(s, lo));
  const rest = restBlocks(p).reduce((a, [s, e]) => a + clip(day0 + s * 60000, day0 + e * 60000), 0);
  const work = runs.filter((r) => r.phoneId === p.id && r.startedAt).reduce((a, r) => a + clip(r.startedAt!, r.endedAt ?? Date.now()), 0);
  const avail = Math.max(H, SPAN_H * H - rest);
  return { pct: Math.round((work / avail) * 1000) / 10, work, free: Math.max(0, avail - work) };
}

/** 手机 (prototype `#v-phones`, UI_SPEC §6): 日程 (timelines, usage) and 设备. */
export function Phones({ ctx, id, tab: want, tick, visible, connection,accountId }: { ctx: Ctx; accountId?:string; id?: string; tab?: string; tick: number; visible: string[]; connection:(id:string)=>string }) {
  // Given a phone: its 设备 page, unless the caller asked for the 日程 (the picture-in-picture's 日程 button).
  const tab = want === "sched" ? "sched" : "dev";
  const [runs, setRuns] = useState<RunView[]>([]);
  const sel = id;
  const setSel = (id: string) => ctx.go({page:"phones",id,tab:want});
  const day0 = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }, [tick]);
  useEffect(() => { if(tab!=="sched")return;let live=true;loop.phoneRuns(null, day0).then(v=>{if(live)setRuns(v)}).catch(() => {if(live)setRuns([])}); return ()=>{live=false}; }, [tick,tab,day0]);

  const cur = ctx.phones.find((p) => p.id === sel) ? sel : ctx.phones[0]?.id;
  const cn = ctx.phones.filter((p) => p.region === "cn").length;
  return (
    <div className="phw">
      <div className="phtop">
        <div className="space-heading">
          <h1>手机</h1>
          <p>{`${ctx.phones.length} 部 · 国内 ${cn} · 海外 ${ctx.phones.length - cn} · ${connection(cur ?? "")}`}</p>
        </div>
        <div className="seg"><button className={tab === "sched" ? "on" : ""} onClick={() => ctx.go({page:"phones",id,tab:"sched"})}>日程</button><button className={tab === "dev" ? "on" : ""} onClick={() => ctx.go({page:"phones",id,tab:"dev"})}>设备</button></div>
      </div>
      {tab === "sched"
        ? <Schedule ctx={ctx} runs={runs} day0={day0} cur={cur} setSel={setSel} />
        : <Devices key={cur} tick={tick} connection={connection(cur??"")} accountId={accountId} ctx={ctx} sel={cur} setSel={setSel} visible={visible} initial={want} />}
    </div>
  );
}

function Schedule({ ctx, runs, day0, cur, setSel }: { ctx: Ctx; runs: RunView[]; day0: number; cur?: string; setSel: (s: string) => void }) {
  const x = (t: number) => Math.max(0, Math.min(100, ((t - day0 - START_H * H) / (SPAN_H * H)) * 100));
  const us = ctx.phones.map((p) => ({ p, u: usage(p, runs, day0) }));
  const work = us.reduce((a, v) => a + v.u.work, 0), avail = us.reduce((a, v) => a + v.u.work + v.u.free, 0);
  const avg = avail ? Math.round((work / avail) * 1000) / 10 : 0;
  const idlest = [...us].sort((a, b) => a.u.pct - b.u.pct)[0];
  const p = ctx.phones.find((v) => v.id === cur);
  const pi = ctx.phones.findIndex((v) => v.id === cur);
  const span = (r: RunView) => { const s = r.startedAt ?? r.plannedAt ?? Date.now(); return [s, r.endedAt ?? (r.status === "running" ? Date.now() : s + 120000)] as const; };
  const mine = runs.filter((r) => r.phoneId === cur).sort((a, b) => span(a)[0] - span(b)[0]);
  const pu = p ? usage(p, runs, day0) : null;
  return (
    <div className="phsched">
      <div className="sk1">
        <div className="sm"><b>{avg}%</b><span>平均使用率</span></div>
        <div className="sm"><b>{fmtH(Math.max(0, avail - work))}</b><span>今日未使用时长</span></div>
        <div className="sm"><b>{idlest?.p.name ?? "—"}</b><span>今日使用率最低</span></div>
        <span className="sp" />
        <div className="tll2">
          <span><i style={{ background: "var(--blue)" }} />发布</span>
          <span><i style={{ background: "var(--mint)" }} />日常</span>
          <span><i style={{ background: "var(--amber)" }} />养号</span>
          <span><i style={{ background: "var(--orange)" }} />需要你</span>
          <span><i className="hz" />休息</span>
        </div>
      </div>
      <div className="pnl tlp2">
        <div className="tlh2">
          <span>今天</span>
          <div className="ax">{[6, 8, 10, 12, 14, 16, 18, 20, 22, 24].map((h) => <span key={h} style={{ left: `${((h - START_H) / SPAN_H) * 100}%` }}>{String(h).padStart(2, "0")}</span>)}</div>
          <span style={{ textAlign: "right" }}>使用率</span>
        </div>
        {us.map(({ p: ph, u }, i) => (
          <div key={ph.id} className={`lane2 ${ph.id === cur ? "on" : ""}`} onClick={() => setSel(ph.id)}>
            <div className="ln2"><b>{letter(i)}</b><span>{ph.name}<small><span className={`rg ${ph.region}`}>{RG(ph.region)}</span>{ph.city ? ` ${ph.city}` : ""}</small></span></div>
            <div className="trk2">
              {restBlocks(ph).map(([a, b], k) => {
                const l = x(day0 + a * 60000), r = x(day0 + b * 60000);
                return r > l ? <div key={`r${k}`} className="blk2 rest" style={{ left: `${l}%`, width: `${r - l}%` }} title={`${ph.quietFrom}–${ph.quietTo} 休息（${ph.timezone}）`}>{r - l > 6 ? "休息" : ""}</div> : null;
              })}
              {runs.filter((r) => r.phoneId === ph.id).map((r) => {
                const [s, e] = span(r);
                const k = kindOf(r);
                return (
                  <div key={r.id} className={`blk2 ${k}${r.status === "queued" || r.status === "yielded" ? " queued" : ""}${r.status === "failed" ? " failed" : ""}`}
                    title={`${hhmm(s)}–${hhmm(e)} ${skillTitle(r.skillId)}${r.handle ? ` · ${r.handle}` : ""}${r.status === "failed" ? " · 失败" : ""}`}
                    style={{ left: `${x(s)}%`, width: `${Math.max(0.4, x(e) - x(s))}%` }} onClick={(ev) => { ev.stopPropagation(); ctx.trace(r.id); }}>
                    {e - s >= 0.6 * H ? skillTitle(r.skillId) : ""}
                  </div>
                );
              })}
              <div className="nowl" style={{ left: `${x(Date.now())}%` }} />
            </div>
            <div className="ut"><b>{u.pct}%</b><small>空闲 {fmtH(u.free)}</small></div>
          </div>
        ))}
        {ctx.phones.length === 0 && <div className="empty-state" style={{ margin: 16 }}>还没有手机 · <a onClick={ctx.addPhone}>添加一部</a></div>}
      </div>
      {p && pu && (
        <div className="pnl pq2">
          <h4>{letter(pi)} · {p.name} · 今天的安排<span>已用 {fmtH(pu.work)} · 空闲 {fmtH(pu.free)}</span></h4>
          <div className="pq2-l">
            {mine.map((r) => {
              const [s, e] = span(r);
              const k = kindOf(r);
              const note = r.status === "failed" ? `失败${r.error ? `：${r.error.slice(0, 40)}` : ""}` : r.status === "queued" ? "排队" : r.status === "yielded" ? "让路，稍后继续" : r.status === "running" ? "进行中" : r.status === "waiting" ? "等你处理" : "";
              return (
                <div key={r.id} className={`qr2 ${r.status}`} onClick={() => ctx.trace(r.id)}>
                  <span className="t mono">{hhmm(s)}–{hhmm(e)}</span>
                  <i className={`sq ${k}`} />
                  <span>{skillTitle(r.skillId)}{r.handle ? ` · ${r.handle}` : ""}{note && <small className={r.status === "failed" ? "down" : ""}>{note}</small>}</span>
                  <span className="lbl">{KIND_NAME[k]}</span>
                </div>
              );
            })}
            {mine.length === 0 && <div className="dim" style={{ padding: "10px 0", fontSize: "var(--text-sm)" }}>今天还没有安排 · 在对话中安排工作</div>}
          </div>
        </div>
      )}
    </div>
  );
}

type DevTab = "overview" | "apps" | "env" | "set" | "diag";

function Devices({ctx,sel,setSel,visible,initial,accountId,tick,connection}: {tick:number;connection:string;ctx:Ctx;accountId?:string;sel?:string;setSel:(id:string)=>void;visible:string[];initial?:string}) {
  const p = ctx.phones.find((v) => v.id === sel);
  const i = ctx.phones.findIndex((v) => v.id === sel);
  const owner=p&&ctx.remoteControl[p.id];
  const taken = p ? ctx.taken.includes(p.id)&&!owner : false;
  const tab: DevTab = initial==="apps" || initial==="env" || initial==="set" || initial==="diag" ? initial : "overview";
  const setTab = (next:DevTab) => ctx.go({page:"phones",id:sel,tab:next,accountId});
  const accts = ctx.today?.accounts ?? [];
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [infoErr, setInfoErr] = useState<string | null>(null);
  const [reboot, setReboot] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => (p && stage.current ? registerStage(p.id, stage.current) : undefined), [p?.id]);
  useClipKeys(ctx, p?.serial, taken&&!!p&&!blocked(p));
  const teaching = useTeach().phoneId === p?.id && taken;
  useIdleRelease(ctx, p?.id, taken && !teaching);

  const [mirrorRevision,resetMirror]=useState(0);
  const infoRequest = useRef(0);
  const loadInfo = () => {
    const request=++infoRequest.current;
    if (!p || blocked(p)) return;
    setInfoErr(null);
    loop.phoneInfo(p.id).then(v=>{if(request===infoRequest.current)setInfo(v)}).catch((e) => { if(request!==infoRequest.current)return; setInfo(null); setInfoErr(String(e)); });
  };
  useEffect(() => { setInfo(null); loadInfo(); }, [p?.id,p?.serial,p?.linkState]);
  const groups = (["cn", "gl"] as const).map((r) => [r, ctx.phones.filter((v) => v.region === r && visible.includes(v.id))] as const).filter(([, xs]) => xs.length);
  const offline=!!(p&&blocked(p)) || !!p?.waitingBack || (!p?.cloud && ["离线","未授权"].includes(connection));
  const status = !p ? "" : offline ? connection : owner ? "接管端 · "+owner+"，当前仅查看" : teaching ? "示范中" : taken ? "你在操作 · Loop 已暂停" : p.running ? `正在${p.running}` : p.needsYou ? "需要你处理" : p.next ? `待命 · 接下来：${p.next}` : "待命";
  return (
    <div className="pv">
      <div className="pv-list">
        {groups.map(([r, xs]) => (
          <div key={r}>
            <div className="gh2"><span className={`rg ${r}`} style={{ marginRight: 6 }}>{RG(r)}</span>{r === "cn" ? "中国大陆生态" : "Google 生态"}</div>
            {xs.map((v) => {
              const k = ctx.phones.indexOf(v);
              const mine = accts.filter((a) => a.phoneId === v.id);
              return (
                <div key={v.id} data-active-id={v.id===sel?v.id:undefined} className={`pi2 ${v.id === sel ? "on" : ""}`} onClick={() => setSel(v.id)}>
                  <div className="mini2">{!blocked(v)&&<Screen serial={v.serial} thumb={3000} />}</div>
                  <div style={{ minWidth: 0 }}>
                    <div className="t1">{letter(k)} · {v.name}</div>
                    <div className="t2">{[v.model, v.city].filter(Boolean).join(" · ") || v.serial}</div>
                    <div className="ids">
                      {[...new Set(mine.map((a) => a.platform))].map((platform) => <AppIcon key={platform} id={platform} size={18} />)}
                      {v.needsYou > 0 && <span className="st hot">需要你</span>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
        <button className="addp" onClick={ctx.addPhone}><Icon name="plus" size={17}/> 添加一部手机<small>USB、无线或云手机 · 已有 {ctx.phones.length} 部</small></button>
      </div>

      {p ? (
        <>
          <div className="pc">
            <div className="pc-h"><span className={`pd ${p.needsYou || taken ? "or" : ""}`} />{status}</div>
            <div className="phone-fit">
              <div data-file-target={p?.id} ref={stage} className={`phone ${teaching ? "teach" : taken ? "taken" : ""}`}>
                <div className="scr">{blocked(p)?<div className="dh-blocked">{linkLabel(p.linkState)}</div>:<Screen key={mirrorRevision} serial={p.serial} interactive={taken} cloud={p.cloud} quality={p.quality} onHelp={() => setTab("diag")} />}</div>
              </div>
            </div>
            <div className="pc-ctl">
                <div className="row2" style={{ gap: 8 }}>
                  <button disabled={teaching || !!owner || (offline && !taken)} className={`btn wide ${taken ? "pri" : "or"}`} style={{ flex: 1 }} onClick={async () => { try { await loop.takeover(p.id, !taken); ctx.refresh(); } catch (e) { ctx.toast(String(e), true); } }}>
                    {taken ? "交还给 Loop" : <><Ico d={I.hand} size={16} />接管</>}
                  </button>
                </div>
              {taken && !blocked(p) && <TakeoverControls serial={p.serial} cloud={p.cloud} />}
              {!blocked(p)&&<PhoneTools ctx={ctx} serial={p.serial} name={p.name} phoneId={p.id} taken={taken} power onReboot={p.cloud ? undefined : () => setReboot(true)} />}
            </div>
          </div>
          <div className="pd2">
            <div className="pd2-h">
              <span className="pd2-l">{letter(i)}</span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <h2>{p.name}{info?.marketName || p.model ? <span className="dim"> · {info?.marketName || p.model}</span> : null}</h2>
                <div className="m"><span className={`rg ${p.region}`}>{RG(p.region)}</span>{info ? ` Android ${info.android}` : ""} · <span className="mono">{p.serial}</span></div>
              </div>
              <button className="plain" onClick={()=>ctx.go({page:"acct",phoneId:p.id,focus:"device-accounts"})}>{accts.filter(a=>a.phoneId===p.id).length} 个账号 ›</button>
              {p.cloud && (
                <div className="row2">
                  <button className="btn sm" disabled title="云手机平台暂未开放这个接口">更换 IP</button>
                  <button className="btn sm or" disabled title="云手机平台暂未开放这个接口">一键新机</button>
                </div>
              )}
            </div>
            <div className="tabs" style={{ margin: "0 0 14px" }}>
              {([["overview", "运行概况"], ["apps", "应用管理"], ["env", "网络与环境"], ["set", "设备设置"], ["diag","设备健康"]] as [DevTab, string][]).map(([k, l]) => (
                <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>
              ))}
            </div>
            <div className="pd2-b">
              {getTransport() === tauriTransport && <SpeechPanel key={p.serial} phone={p}/>}
              {tab === "overview" && <DeviceOverview key={p.id} ctx={ctx} p={p} tick={tick} pick={accountId} info={info}
                offline={offline} status={status} connection={connection} setTab={setTab} />}
              {tab === "apps" && <AppsTab key={p.id} ctx={ctx} p={p} info={info} err={infoErr} reload={loadInfo} />}
              {tab === "env" && <EnvTab ctx={ctx} p={p} info={info} err={infoErr} reload={loadInfo} />}
              {tab === "set" && <SetTab ctx={ctx} p={p} />}
              {tab === "diag" && <><button className="plain" onClick={()=>setTab("overview")}>‹ 返回运行概况</button><HealthPanel key={p.id} ctx={ctx} p={p} tick={tick} onMirror={()=>resetMirror(n=>n+1)}/></>}
            </div>
          </div>
          {reboot && (
            <Sheet icon="↻" title={`重启 ${p.name}？`} width={460} onClose={() => setReboot(false)}
              foot={<><span className="sp" /><button className="btn gh" onClick={() => setReboot(false)}>取消</button>
                <button className="btn pri" onClick={async () => {
                  setReboot(false);
                  try { await loop.rebootPhone(p.id); ctx.toast(`${p.name} 正在重启 · 大约 1 分钟后画面自动回来`); }
                  catch (e) { ctx.toast(String(e), true); }
                }}>重启</button></>}>
              <p style={{ margin: 0, fontSize: "var(--text-body)", lineHeight: 1.7 }}>手机会关机再开机，大约需要 1 分钟。开机后画面会自动重新连上。<br />用无线调试连接的：有的手机重启后要在手机上重新打开「无线调试」。</p>
            </Sheet>
          )}
        </>
      ) : (
        <div className="pc"><div className="empty-state">选一部手机，或者先添加一部</div></div>
      )}
    </div>
  );
}

function DeviceOverview({ctx,p,tick,pick,info,offline,status,connection,setTab}:{
  ctx:Ctx; p:PhoneView; tick:number; pick?:string; info:DeviceInfo|null; offline:boolean;
  status:string; connection:string; setTab:(tab:DevTab)=>void;
}) {
  const [work,setWork]=useState<Assigned>();
  const [error,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    loop.assigned(null,p.id).then(v=>{if(live){setWork(v);fail(false)}}).catch(()=>{if(live){fail(true);setWork(undefined)}});
    return ()=>{live=false};
  },[p.id,tick]);
  const accounts=ctx.today?.accounts.filter(a=>a.phoneId===p.id)??[];
  const source=accounts.find(a=>a.id===pick);
  const account=(a:AccountView)=> <button className="plain" onClick={()=>ctx.go({page:"acct",id:a.id,tab:"jobs"})}>{platformName(a.platform)} · {a.handle} ›</button>;
  const needs=ctx.today?.asks.filter(a=>a.phoneId===p.id || (!a.phoneId && accounts.some(x=>x.id===a.accountId)))??[];
  const drafts=ctx.today?.drafts.filter(d=>d.phoneId===p.id || (!d.phoneId && accounts.some(x=>x.id===d.accountId)))??[];
  const runs=work?.upcoming??[];
  const now=Date.now();
  const oneOffs=work?.oneOffs?.filter(t=>["queued","asking","need_you","running","paused"].includes(t.status))??[];
  const taken=ctx.taken.includes(p.id)||!!ctx.remoteControl[p.id];
  const affected=runs.filter(r=>!r.held && !r.blocked && (!r.plannedAt||r.plannedAt<=now||r.status==="running")).length+
    oneOffs.filter(t=>t.status==="running").length;
  const label=(r:Assigned["upcoming"][number])=>{
    if(r.held||r.blocked||r.status==="waiting")return workStatus(r);
    if(r.status!=="running" && r.plannedAt && r.plannedAt>now)return when(r.plannedAt)+" 计划";
    if(offline)return "等待连接";
    if(taken)return "等待交还";
    if(r.status==="running")return r.startedAt?"已用 "+Math.max(1,Math.ceil((now-r.startedAt)/60000))+" 分钟":"执行中";
    if (r.status==="queued" && (runs.some(x=>x.status==="running") || oneOffs.some(t=>t.status==="running"))) return "手机占用中";
    return r.status==="queued"&&r.plannedAt && r.plannedAt<now-60000?"比计划晚 "+Math.floor((now-r.plannedAt)/60000)+" 分钟":workStatus(r);
  };
  const live=runs.filter(r=>r.status==="running"||r.status==="waiting");
  const upcoming=runs.filter(r=>r.status!=="running"&&r.status!=="waiting");
  const row=(r:Assigned["upcoming"][number])=>{
    const a=accounts.find(x=>x.id===r.accountId);
    return <div className="device-run" key={r.id}>
      <div><button className="plain" onClick={()=>ctx.trace(r.id)}>{skillTitle(r.skillId)} ›</button>
        <small>{a?account(a):r.handle}</small></div>
      <span>{label(r)}</span>
    </div>;
  };
  const scheduled=ctx.scheduled.filter(s=>!s.browser&&!s.error&&accounts.some(a=>a.id===s.accountId)).sort((a,b)=>a.plannedAt-b.plannedAt);
  const queue = [
    ...upcoming.map(r=>({at:r.plannedAt??0,node:row(r)})),
    ...scheduled.map(s=>({at:s.plannedAt,node:<div key={s.id} className="device-run"><div>{s.title}<small>{account(accounts.find(a=>a.id===s.accountId)!)}</small></div><span>{when(s.plannedAt)} 发布</span></div>}))
  ].sort((a,b)=>a.at-b.at).map(x=>x.node);
  return <section className="device-overview">
    <div className="device-current">
      <b>{offline?connection:taken?status:live.length||oneOffs.length?"当前工作":status}</b>
      {work && (offline||taken) && <span>{affected?affected+" 项执行中或已到时间的工作可能受影响":"暂无需要占用手机的工作"}</span>}
      {offline && <button className="btn sm" onClick={()=>setTab("diag")}>排查连接</button>}
      {live.map(row)}
      {p.waitingBack && <small>已断连 {Math.max(1,Math.floor((now-p.waitingBack.since)/1000))} 秒 · 最长等待 {p.waitingBack.limitSec} 秒</small>}
      {p.needsYou>0 && <button className="plain" onClick={()=>ctx.go({page:"today",focus:"todo-"+(needs[0]?.accountId??drafts[0]?.accountId??"other")})}>
        {needs[0]?.title || (drafts.length ? drafts.length+" 份草稿待确认" : "查看待办")} · 去处理 ›
      </button>}
      {oneOffs.map(t=><div key={t.id} className="device-run">
        <button className="plain" onClick={()=>{select(t.threadId);ctx.openChat()}}>{t.title} ›</button>
        <span>{t.status==="queued"?"已排队":t.question||workStatus({skillId:"",status:t.status})}</span></div>)}
      {!offline&&!taken&&affected>0&&<small>接管会暂停 Loop 在这部手机上的操作</small>}
    </div>
    {source? <div className="device-source">来自 {account(source)}</div> : pick && ctx.today && <span role="alert">原账号已不在这部手机上，请核对设备。</span>}
    {accounts.filter(a=>a.status==="bad"||a.status==="paused").map(a=><div className="device-run" key={a.id}>{account(a)}<span>{a.statusNote||"账号需检查"}</span></div>)}
    <div><div className="device-run"><b>排队与排期</b><button className="plain" onClick={()=>ctx.go({page:"phones",id:p.id,tab:"sched"})}>查看日程 ›</button></div>
      {error?<button className="plain" onClick={ctx.refresh}>队列读取失败，重试</button>:!work?<small>正在读取队列…</small>:
      !upcoming.length&&!scheduled.length?<small>暂无排队或排期的工作</small>:queue}
    </div>
    <div className="device-meta">
      <button className="plain" onClick={()=>setTab("env")}>{!offline&&info?[info.network==="wifi"?"Wi-Fi":info.network==="cellular"?"移动网络":info.network,info.battery!=null?"电量 "+info.battery+"%":"",info.storageFree!=null?"剩余 "+fsize(info.storageFree):""].filter(Boolean).join(" · ")||"网络与环境":"网络与环境"} ›</button>
      <span>当地 {p.quietFrom}–{p.quietTo} 休息</span>
    </div>
    {!offline && !p.cloud && connection==="连接待核实" && <button className="plain" onClick={()=>setTab("diag")}>排查连接</button>}
  </section>;
}

function InfoState({ err, reload }: { err: string | null; reload: () => void }) {
  return err
    ? <div className="pnl" style={{ padding: 14 }}><div className="down" style={{ fontSize: "var(--text-sm)" }}>{err}</div><button className="btn sm" style={{ marginTop: 10 }} onClick={reload}>重试</button></div>
    : <div className="dim" style={{ padding: 8 }}>正在读手机信息…</div>;
}

function AppsTab({ ctx, p, info, err, reload }: { ctx: Ctx; p: PhoneView; info: DeviceInfo | null; err: string | null; reload: () => void }) {
  const [apps, setApps] = useState<PhoneApp[] | null>(null);
  const [appsErr, setAppsErr] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string[]>([]);
  const [removing, setRemoving] = useState<PhoneApp | null>(null);
  const [diagnosing, setDiagnosing] = useState<PhoneApp | null>(null);
  const [watching, setWatching] = useState<PhoneApp | null>(null);
  const [q, setQ] = useState("");
  const appLink = (a:{name:string;package:string}) => {
    const id = platforms.find(x=>x.package===a.package)?.id ?? "app:"+a.package;
    return <button className="plain" title={a.name || "其他应用"} onClick={()=>ctx.go({page:"apps",id,phoneId:p.id})}>
      <AppIcon id={id} name={a.name || "其他应用"} size={28}/>
    </button>;
  };
  const loadApps = () => { setAppsErr(null); loop.phoneApps(p.id).then(setApps).catch((e) => { setApps([]); setAppsErr(String(e)); }); };
  useEffect(() => { setApps(null); loadApps(); }, [p.id]);
  const install = async () => {
    const r = await open({ multiple: true, filters: [{ name: "安卓安装包", extensions: ["apk"] }] });
    const files = r ? (Array.isArray(r) ? r : [r]) : [];
    for (const f of files) {
      const nm = f.split(/[\\/]/).pop() ?? f;
      setInstalling((xs) => [...xs, nm]);
      try { await loop.installApk(p.id, f); ctx.toast(`已装到 ${p.name}：${nm}`); }
      catch (e) { ctx.toast(`${nm}：${String(e)}`, true); }
      finally { setInstalling((xs) => xs.filter((x) => x !== nm)); }
    }
    if (files.length) { loadApps(); reload(); }
  };
  const uninstall = async (a: PhoneApp) => {
    setRemoving(null);
    try { await loop.uninstallApp(p.id, a.package); ctx.toast(`已从 ${p.name} 卸载 ${a.name || "这个应用"}`); loadApps(); reload(); }
    catch (e) { ctx.toast(String(e), true); }
  };
  const used = (pkg: string) => info?.apps.find((x) => x.package === pkg && x.skills.length);
  const shown = (apps ?? []).filter((a) => !q || a.package.includes(q.toLowerCase()) || a.name.includes(q));
  const missing = info && p.region === "cn" && !info.apps.some((a) => a.package === "com.xingin.xhs");
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div className="lockn">建议在应用商店里关掉这些 App 的自动更新。流程按验证过的版本做，App 改版后先在这里看还在不在范围内，再决定更新。</div>
      {!info ? <InfoState err={err} reload={reload} /> : (
        <div className="pnl" style={{ padding: "6px 14px" }}>
          <div className="apl-h">Loop 用到的 App</div>
          {info.apps.map((a) => (
            <div key={a.package} className="apr2">
              <span className="ap-ic">{appLink(a)}</span>
              <div style={{ minWidth: 0 }}>
                <div className="dim" style={{ fontSize: "var(--text-xs)" }}>{a.skills.length ? `${a.skills.length} 个流程用到（${a.skills.join("、")}）· 验证过 ${a.verifiedRange || "所有版本"}` : "没有技能用到"}</div>
              </div>
              <span className="mono" style={{ fontSize: 12 }}>{a.version}</span>
              {a.verified === true ? <span className="st ok">已验证</span> : a.verified === false ? <span className="st need" title={`流程验证过 ${a.verifiedRange}`}>超出验证范围</span> : <span className="dim" style={{ fontSize: "var(--text-xs)" }}>—</span>}
            </div>
          ))}
          {missing && (
            <div className="apr2">
              <span className="ap-ic"><AppIcon id="xhs" size={28}/></span>
              <div><div>运营流程依赖</div><div className="dim" style={{ fontSize: "var(--text-xs)" }}>从应用商店安装，或选择 APK</div></div>
              <span className="dim">—</span>
              <span className="st bad">未安装</span>
            </div>
          )}
          {info.apps.length === 0 && !missing && <div className="dim" style={{ padding: "10px 0" }}>没有检测到常用的 App</div>}
        </div>
      )}
      {info?.apps.filter(a=>a.skills.length>0).map(app=><Compatibility key={app.package+app.version} ctx={ctx} primary={p} app={app}/>)}
      <div className="pnl" style={{ padding: "6px 14px 10px" }}>
        <div className="apl-h">
          这部手机上装的 App{apps ? <span className="dim"> · {apps.length} 个</span> : null}
          <span style={{ flex: 1 }} />
          {(apps?.length ?? 0) > 8 && <input className="apl-q" placeholder="找 App" value={q} onChange={(e) => setQ(e.target.value)} />}
          <button className="btn sm" disabled={installing.length > 0} onClick={install}>{installing.length ? `正在安装 ${installing[0]}…` : <><Icon name="plus" size={14}/> 安装 APK</>}</button>
        </div>
        {apps === null && <div className="dim" style={{ padding: "8px 0", fontSize: "var(--text-sm)" }}>正在读取…</div>}
        {appsErr && <div className="down" style={{ padding: "8px 0", fontSize: "var(--text-sm)" }}>{appsErr}</div>}
        {apps && !appsErr && apps.length === 0 && <div className="dim" style={{ padding: "8px 0", fontSize: "var(--text-sm)" }}>没有自己装的 App</div>}
        <div className="apl">
          {shown.map((a) => (
            <div key={a.package} className="apr3">
              <span className="ap-ic">{appLink(a)}</span>
              <div style={{ minWidth: 0 }}>
                <div className="apr3-n" title={a.package}>{a.name || a.package}</div>
              </div>
              <span className="mono dim" style={{ fontSize: "var(--text-xs)" }}>{a.version || "—"}</span>
              <div className="row">
                {getTransport() === tauriTransport && <button className="btn sm" onClick={() => setWatching(a)}>监测文字</button>}
                {getTransport() === tauriTransport && <button className="btn sm" onClick={() => setDiagnosing(a)}>诊断</button>}
                <button className="btn sm gh danger" onClick={() => setRemoving(a)}>卸载</button>
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="src">安装包从这台电脑装到手机（.apk）· 系统自带的 App 不在列表里 · <a onClick={() => { reload(); loadApps(); }}>刷新</a></div>
      {diagnosing && <AppDiagnosis phone={p} app={diagnosing} onClose={() => setDiagnosing(null)}/>}
      {watching && <TextWatch phone={p} app={watching} onClose={() => setWatching(null)}/>}
      {removing && (
        <Sheet icon="⊖" title={`卸载 ${removing.name || "这个应用"}？`} width={480} onClose={() => setRemoving(null)}
          foot={<><span className="sp" /><button className="btn gh" onClick={() => setRemoving(null)}>取消</button><button className="btn rd" onClick={() => uninstall(removing)}>卸载</button></>}>
          <p style={{ margin: 0, fontSize: "var(--text-body)", lineHeight: 1.7 }}>
            从 {p.name} 上卸载 {removing.name || "这个应用"}，它在手机上的数据会一起删除。
            {used(removing.package) && <><br /><b className="down">Loop 的「{used(removing.package)!.skills.join("、")}」要用它：卸载后这些事做不了，账号登录也要重新来。</b></>}
          </p>
        </Sheet>
      )}
    </div>
  );
}

function EnvTab({ ctx, p, info, err, reload }: { ctx: Ctx; p: PhoneView; info: DeviceInfo | null; err: string | null; reload: () => void }) {
  if (!info) return <InfoState err={err} reload={reload} />;
  const row = (k: string, v: React.ReactNode) => <div className="r"><span className="k">{k}</span><span className="v">{v || <span className="dim">—</span>}</span></div>;
  const net = info.network === "wifi" ? "Wi‑Fi" : info.network === "cellular" ? "移动数据" : info.network === "ethernet" ? "有线" : "";
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div className="envg">
        <div className="pnl kvp">
          <h4>系统 <span className={`rg ${p.region}`}>{RG(p.region)}</span></h4>
          {row("机型", [info.marketName, `${info.brand} ${info.model}`].filter(Boolean).join(" · "))}
          {row("系统", `Android ${info.android}`)}
          {row("版本号", info.rom && <span className="mono">{info.rom}</span>)}
          {row("屏幕", info.screen)}
          {row("电量", info.battery != null ? `${info.battery}%${info.charging ? " · 充电中" : ""}` : "")}
          {row("存储", info.storageFree != null && info.storageTotal ? `剩 ${fsize(info.storageFree)} / 共 ${fsize(info.storageTotal)}` : "")}
        </div>
        <div className="pnl kvp">
          <h4>网络 · IP</h4>
          {row("网络", [net, info.wifiName].filter(Boolean).join(" · "))}
          {row("本机地址", info.localIp && <span className="mono">{info.localIp}</span>)}
          {row("代理", info.proxy ? <span className="mono">{info.proxy}</span> : "没有")}
          {row("运营商", info.carrier || "没有 SIM 卡")}
          {row("出口 IP", p.exitIp ? <span className="mono">{p.exitIp}{p.city ? ` · ${p.city}` : ""}</span> : "")}
          {row("时区", info.timezone || p.timezone)}
          {row("语言", info.locale)}
        </div>
      </div>
      <ProxyPanel ctx={ctx} p={p} cur={info.proxy} onSaved={reload} />
      {info.timezone && info.timezone !== p.timezone && <div className="lockn warn"><Icon name="warning" size={14}/> 手机系统时区（{info.timezone}）和 Loop 里这部手机的作息时区（{p.timezone}）不一致，休息时间以 Loop 的为准。</div>}
          <div className="lockn">区域在添加时选定，之后不可更改。要换区域，请新添加一部手机，再把账号迁过去。</div>
      <div className="src"><a onClick={reload}>刷新</a></div>
    </div>
  );
}

/** 网络代理: the phone's global HTTP proxy (apps that follow the system proxy use it). */
function ProxyPanel({ ctx, p, cur, onSaved }: { ctx: Ctx; p: PhoneView; cur: string; onSaved: () => void }) {
  const [host, setHost] = useState(cur.split(":")[0] ?? "");
  const [port, setPort] = useState(cur.split(":")[1] ?? "");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setHost(cur.split(":")[0] ?? ""); setPort(cur.split(":")[1] ?? ""); }, [cur, p.id]);
  const save = async (on: boolean) => {
    setBusy(true);
    try {
      const now = await loop.setPhoneProxy(p.id, on ? host.trim() : "", on ? Number(port) || null : null);
      ctx.toast(now ? `${p.name} 的代理已设为 ${now}` : `${p.name} 已关闭代理`);
      onSaved();
    } catch (e) { ctx.toast(String(e), true); } finally { setBusy(false); }
  };
  return (
    <div className="pnl kvp">
      <h4>网络代理<span className={`st ${cur ? "ok" : ""}`} style={{ fontWeight: 400 }}>{cur ? `使用中 · ${cur}` : "未设置"}</span></h4>
      <div className="pxf">
        <input placeholder="代理地址，如 192.168.1.10" value={host} onChange={(e) => setHost(e.target.value)} />
        <span className="dim">:</span>
        <input className="pxp" placeholder="端口" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))} />
        <button className="btn sm pri" disabled={busy || !host.trim() || !port} onClick={() => save(true)}>{cur ? "更改" : "设置"}</button>
        {cur && <button className="btn sm gh" disabled={busy} onClick={() => save(false)}>关闭代理</button>}
      </div>
      <div className="dim pxn">整机的 HTTP 代理：遵循系统代理的 App（包括小红书和浏览器）都会走它。只支持不需要账号密码的 HTTP 代理；要用 SOCKS 或带认证的，请在手机上装代理 App。设好后看上面的「出口 IP」是否变了（下次读数据时更新）。</div>
    </div>
  );
}

function SetTab({ ctx, p }: { ctx: Ctx; p: PhoneView }) {
  const [removing, setRemoving] = useState(false);
  const rename = async (name: string) => {
    try { await loop.renamePhone(p.id, name); ctx.toast(`已改名为「${name}」`); ctx.refresh(); }
    catch (e) { ctx.toast(String(e), true); throw e; }
  };
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div className="pnl kvp">
        <div className="r"><span className="dim">名称</span><span><Rename value={p.name} save={rename} title="点击改名" /></span></div>
        <div className="r"><span className="dim">投屏清晰度</span><span><QualityPicker ctx={ctx} phone={p} small /></span></div>
        <div className="r"><span className="dim">休息时间</span><span>{p.quietFrom}–{p.quietTo}（{p.timezone}，按手机当地时间）</span></div>
        <div className="r"><span className="dim">连接方式</span><span><span className="mono">{p.serial}</span>{p.cloud ? " · 云手机" : p.serial.includes(":") ? " · 无线" : " · USB"}</span></div>
      </div>
      <div className="row2"><span style={{ flex: 1 }} /><button className="btn sm gh danger" onClick={() => setRemoving(true)}>移除这部手机</button></div>
      {removing && <RemoveSheet kind="phone" id={p.id} name={p.name} toast={ctx.toast} onClose={() => setRemoving(false)} onDone={ctx.refresh} />}
    </div>
  );
}
