import { useEffect, useState } from "react";
import { AccountView, CalItem, fans, hhmm, loop, LiveView, PostRow, schedText, signed, SkillCard, SpaceDef, STATUS, TRUST, ago } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "../ui/Sheet";

const ICON: Record<string, string> = { publish: "↑", reply_comments: "💬", read_stats: "📊", warmup: "🌱", morning_check: "☀" };

/** 空间 · 社媒运营 (prototype `#v-ops`): the accounts at a glance and the skills this space offers. */
export function Space({ ctx, space, tab, tick, newTask }: { ctx: Ctx; space: SpaceDef; tab?: string; tick: number; newTask: (skill?: string, kind?: "rep" | "pub") => void }) {
  const [t, setT] = useState(tab ?? "acct");
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [live, setLive] = useState<LiveView[]>([]);
  useEffect(() => { if (tab) setT(tab); }, [tab]);
  useEffect(() => { loop.live().then(setLive).catch(() => {}); }, [tick]);
  useEffect(() => {
    loop.accounts().then(setAccounts).catch(() => {});
    loop.skills(space.id).then(setSkills).catch((e) => ctx.toast(String(e), true));
  }, [space.id, tick]);
  const personas = new Set(accounts.map((a) => a.personaName)).size;
  const delta = accounts.reduce((s, a) => s + (a.delta ?? 0), 0);
  const followers = accounts.reduce((s, a) => s + (a.followers ?? 0), 0);
  const runs = skills.reduce((s, k) => s + k.runs30d, 0);
  const ok = skills.reduce((s, k) => s + k.ok30d, 0);
  return (
    <div className="ov2">
      <div className="ph2">
        <div>
          <div className="sph"><span className="pk2">◆ 空间</span>{personas} 个人设 · {accounts.length} 个账号</div>
          <h1 className="t">{space.name}</h1>
        </div>
        <div className="r">
          <div className="seg">
            <button className={t === "live" ? "on" : ""} onClick={() => setT("live")}>实时{live.length > 0 && <span className="badge" style={{ marginLeft: 4 }}>{live.length}</span>}</button>
            <button className={t === "acct" ? "on" : ""} onClick={() => setT("acct")}>账号一览</button>
            <button className={t === "ct" ? "on" : ""} onClick={() => setT("ct")}>内容表现</button>
            <button className={t === "cal" ? "on" : ""} onClick={() => setT("cal")}>日历</button>
            <button className={t === "tpl" ? "on" : ""} onClick={() => setT("tpl")}>可用流程</button>
          </div>
          <button className="btn pri" onClick={() => newTask(undefined, "pub")}>↑ 发布内容</button>
        </div>
      </div>
      <div className="roi">
        <div><div className="k">粉丝</div><div className="n">{fans(followers)}</div><div className="s">{accounts.length} 个账号合计 · 昨天 {signed(delta)}</div></div>
        <div><div className="k">在跑的流程</div><div className="n">{skills.filter((s) => s.accounts.length).length} / {skills.length}</div><div className="s">交给 Loop 的日常</div></div>
        <div><div className="k">近 30 天运行</div><div className="n">{runs}</div><div className="s">次</div></div>
        <div><div className="k">成功率</div><div className="n" style={{ color: runs ? "var(--mint)" : undefined }}>{runs ? `${Math.round((ok / runs) * 100)}%` : "—"}</div><div className="s">近 30 天</div></div>
      </div>
      <div className="obody">
        {t === "live" && <Live ctx={ctx} live={live} accounts={accounts} reload={() => loop.live().then(setLive)} />}
        {t === "ct" && <Posts ctx={ctx} tick={tick} />}
        {t === "cal" && <Calendar ctx={ctx} accounts={accounts} tick={tick} />}
        {t === "acct" && (
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="arow h"><span>账号</span><span>手机</span><span>粉丝</span><span>昨天</span><span>回评论</span><span>状态</span></div>
            {accounts.map((a) => {
              const p = ctx.phones.find((x) => x.id === a.phoneId);
              return (
                <div key={a.id} className="arow" onClick={() => ctx.go({ page: "acct", id: a.id })}>
                  <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <span className="ava" style={{ width: 26, height: 26, fontSize: 11 }}>{a.personaName.slice(0, 1) || "号"}</span>
                    <span style={{ minWidth: 0 }}><b style={{ fontWeight: 500 }}>{a.handle}</b><small className="dim" style={{ display: "block", fontSize: 11 }}>人设 · {a.personaName}</small></span>
                  </span>
                  <span>{p && <><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span> {p.name}</>}</span>
                  <span className="mono">{fans(a.followers)}</span>
                  <span className="mono" style={{ color: (a.delta ?? 0) < 0 ? "var(--red)" : "var(--mint)", fontSize: 12 }}>{signed(a.delta)}</span>
                  <span className="dim">{a.replyTrust ? TRUST[a.replyTrust] : "未开启"}</span>
                  <span><span className={`st ${a.status}`}>{a.statusNote || STATUS[a.status]}</span></span>
                </div>
              );
            })}
            {accounts.length === 0 && <div className="dim" style={{ padding: 18 }}>还没有账号 · 到「账号」里添加</div>}
          </div>
        )}
        {t === "tpl" && (
          <>
          <div className="dirn" style={{ margin: "0 0 12px" }}>
            <span>这些是 Loop 自带的流程，脚本随 Loop 版本更新，不能直接改。想要自己的？到「手机」点画面下的「示范」，在手机上照着做一遍，Loop 会记成你自己的流程。对话里用「/」选的是「技能」：说明书、脚本、外部工具调用都行，在「设置 → 技能」里装和管理。技能和流程在对话、手机任务里都能用。</span>
          </div>
          <div className="tpl">
            {skills.map((s) => {
              const k = s.id.split(".").pop() ?? "";
              const rate = s.runs30d ? Math.round((s.ok30d / s.runs30d) * 100) : null;
              return (
                <div key={s.id} className="tpc">
                  <div className="h"><span className="ic3">{ICON[k] ?? "✦"}</span><b>{s.title}</b><span className="dim mono" style={{ marginLeft: "auto", fontSize: 11 }}>v{s.version}</span></div>
                  <p>{s.about}</p>
                  <div className="rr">{rate != null ? `近 30 天 ${s.runs30d} 次 · 成功率 ${rate}%` : "还没跑过"}</div>
                  <div className="dim" style={{ fontSize: 11.5 }}>
                    {schedText(s.schedule)}{s.commits.length ? ` · 提交前要放行（${s.commits.map((c) => ({ reply: "发送", publish: "发笔记", like: "点赞", follow: "关注" } as Record<string, string>)[c] ?? c).join("、")}）` : ""}
                  </div>
                  <div className="f">
                    <span className={`st ${s.accounts.length ? "ok" : "fx"}`}>{s.accounts.length ? `${s.accounts.length} 个号在用` : "已有流程"}</span>
                    <button className="btn sm" onClick={() => newTask(s.id, k === "publish" ? "pub" : "rep")}>交给 Loop</button>
                  </div>
                </div>
              );
            })}
            {skills.length === 0 && <div className="dim">这个空间还没有流程</div>}
          </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 实时 (prototype `renderLive`): an account that is 爆了, why, and its comment section. */
function Live({ ctx, live, accounts, reload }: { ctx: Ctx; live: LiveView[]; accounts: AccountView[]; reload: () => void }) {
  if (live.length === 0) {
    return (
      <div>
        <div className="lvh calm"><span className="pd ok" /><b>现在没有在爆的内容</b><span className="dim">· 发布后 2 小时内每 10 分钟读一次数据；互动速度超过本号平时 3 倍，这里会亮起来，回评论自动提速</span></div>
        <div className="card" style={{ padding: "14px 18px", marginTop: 12 }}>
          <h4 className="h4">各个号此刻</h4>
          <div className="log">
            {accounts.map((a) => {
              const p = ctx.phones.find((x) => x.id === a.phoneId);
              return (
                <div key={a.id} className="r" style={{ gridTemplateColumns: "1.2fr 1fr 1fr auto", cursor: "pointer" }} onClick={() => ctx.go({ page: "acct", id: a.id })}>
                  <span>{a.handle}</span><span className="dim">{p?.running ? `正在${p.running}` : p?.next ? `接下来：${p.next}` : "待命"}</span>
                  <span className="dim">{a.statusNote || STATUS[a.status]}</span>
                  <span className="peek" onClick={(e) => { e.stopPropagation(); ctx.pip(a.phoneId); }}>看一眼</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div style={{ display: "grid", gap: 18 }}>
      {live.map((l) => <LiveOne key={l.accountId} ctx={ctx} l={l} reload={reload} />)}
    </div>
  );
}

function LiveOne({ ctx, l, reload }: { ctx: Ctx; l: LiveView; reload: () => void }) {
  const [edit, setEdit] = useState<Record<string, string>>({});
  const last = l.series[l.series.length - 1]?.[1];
  const hours = l.publishedAt ? Math.max(0.25, (Date.now() - l.publishedAt) / 3_600_000) : null;
  const pace = last != null && hours && l.median ? (last / hours) / Math.max(l.median / 24, 1 / 24) : null;
  const W = 300, H = 90;
  const xs = l.series.map((p) => p[0]), ys = l.series.map((p) => p[1]);
  const x0 = Math.min(...xs, l.publishedAt ?? Infinity), x1 = Math.max(...xs, x0 + 1);
  const ymax = Math.max(...ys, l.median ?? 0, 1);
  const X = (t: number) => 10 + ((t - x0) / (x1 - x0)) * (W - 20), Y = (v: number) => H - 10 - (v / ymax) * (H - 20);
  const pending = l.comments.filter((c) => c.status === "pending").length;
  const send = async (c: { draftId: string }, text?: string) => {
    try { await loop.sendDraft(c.draftId, text); ctx.toast(text ? "已按你的改法发送 · 下次会照这样回" : "已发送"); reload(); ctx.refresh(); }
    catch (e) { ctx.toast(String(e), true); }
  };
  return (
    <div>
      <div className="lvh"><span className="pd or" /><b>正在爆</b> · {l.title ? `「${l.title}」` : ""} · {l.handle}{l.publishedAt ? ` · 发布 ${ago(l.publishedAt)}` : ""}<span style={{ flex: 1 }} /><span className="dim">互动速度超过平时 3 倍，自动接管评论区</span></div>
      <div className="lvg">
        <div className="card lvm">
          <h4>它为什么判断「爆了」</h4>
          <div className="vel">
            <div><b>{pace ? `×${pace.toFixed(1)}` : "—"}</b><span>互动速度<br />对比平时</span></div>
            {l.series.length > 1 ? (
              <svg width={W} height={H}>
                {l.median != null && <line x1={10} x2={W - 10} y1={Y(l.median)} y2={Y(l.median)} stroke="var(--fg3)" strokeDasharray="3 3" />}
                <path d={l.series.map((p, i) => `${i ? "L" : "M"}${X(p[0])} ${Y(p[1])}`).join("")} fill="none" stroke="var(--orange)" strokeWidth="2" />
                <text x={W - 10} y={Y(ys[ys.length - 1]) - 4} textAnchor="end" style={{ font: "10px var(--mono)", fill: "var(--orange)" }}>这条</text>
                {l.median != null && <text x={W - 10} y={Y(l.median) - 4} textAnchor="end" style={{ font: "10px var(--mono)", fill: "var(--fg3)" }}>中位数</text>}
              </svg>
            ) : <span className="dim" style={{ fontSize: 12 }}>读到第二次数据后画出走势</span>}
          </div>
          <div className="kv"><span>赞评藏</span><b>{last ?? "—"}</b></div>
          <div className="kv"><span>本号平时（中位数）</span><b>{l.median != null ? Math.round(l.median) : "—"}</b></div>
          <div className="kv"><span>等你确认的评论</span><b style={{ color: pending ? "var(--orange)" : undefined }}>{pending} 条</b></div>
          <h4 style={{ marginTop: 14 }}>接管期间它做了什么</h4>
          <div className="nx2"><span>✓</span>回评论改为每 10 分钟一次，优先级提到读数据之前</div>
          <div className="nx2"><span>✓</span>发布后 2 小时内每 10 分钟读一次这条的数据</div>
          <div className="nx2"><span>⏸</span>敏感评论先不回，等你确认</div>
          <div className="row2" style={{ marginTop: 10 }}><button className="btn sm" onClick={() => ctx.pip(l.phoneId)}>看手机</button><button className="btn sm gh" onClick={() => ctx.go({ page: "acct", id: l.accountId })}>账号详情</button></div>
        </div>
        <div className="card lvc">
          <h4>评论区 · 实时<span>Loop 在回复</span></h4>
          {l.comments.map((c) => (
            <div key={c.draftId} className="lcm">
              <div className="q"><b>{c.user || "粉丝"}</b>{c.text}<span className="dim mono" style={{ marginLeft: "auto", fontSize: 10.5 }}>{hhmm(c.at)}</span></div>
              {c.status === "pending" ? (
                <div className="hold">
                  {edit[c.draftId] === undefined
                    ? <div className="dr"><small>Loop 的草稿 · 等你确认</small>{c.reply}</div>
                    : <div className="dr"><small>你的改法</small><input className="tin" style={{ padding: "6px 10px", fontSize: 13 }} value={edit[c.draftId]} onChange={(e) => setEdit({ ...edit, [c.draftId]: e.target.value })} /></div>}
                  <div className="acts">
                    {edit[c.draftId] === undefined ? <>
                      <button className="btn sm pri" onClick={() => send(c)}>通过</button>
                      <button className="btn sm" onClick={() => setEdit({ ...edit, [c.draftId]: c.reply })}>改一下</button>
                      <button className="btn sm gh" onClick={async () => { await loop.dropDraft(c.draftId); reload(); ctx.refresh(); }}>不回</button>
                    </> : <button className="btn sm pri" onClick={() => send(c, edit[c.draftId])}>发送并教它</button>}
                  </div>
                </div>
              ) : (
                <div className="rp2"><small>Loop · {c.status === "dropped" ? "没有回" : c.status === "edited" ? "按你的改法回复" : "已回复"}</small>{c.status === "dropped" ? "—" : c.reply}</div>
              )}
            </div>
          ))}
          {l.comments.length === 0 && <div className="dim">发布后还没有新评论</div>}
        </div>
      </div>
    </div>
  );
}

const ANCH: [string, string, string, string][] = [
  ["①", "互动速度", "vs 本号中位数", "是否进入「接管」"],
  ["②", "收藏 / 点赞比", "别人想不想存", "这条值不值得复用"],
  ["③", "比平时", "赞评藏 ÷ 中位数", "选题方向对不对"],
  ["④", "两次读数间的变化", "还在长吗", "要不要继续推"],
  ["⑤", "周净涨粉", "账号层", "策略有没有用"],
];

/** The most posts 更新全部 asks the read to take (the skill's own limit, `read_stats.yaml`). */
const FULL_READ_NOTES = 50;

/** 内容表现 (prototype `renderContent`): every post Loop has read, with the few numbers that drive a decision. */
function Posts({ ctx, tick }: { ctx: Ctx; tick: number }) {
  const [rows, setRows] = useState<PostRow[]>([]);
  useEffect(() => { loop.posts().then(setRows).catch((e) => ctx.toast(String(e), true)); }, [tick]);
  const [busy, setBusy] = useState(false);
  // 更新全部: the daily read looks at the newest ten; this reads up to FULL_READ_NOTES of every account (the same skill, asked for more).
  const readAll = async () => {
    setBusy(true);
    try {
      const accts = (await loop.accounts()).filter((a) => a.platform === "xhs");
      for (const a of accts) await loop.runSkillNow("xhs.read_stats", a.phoneId, a.id, { notes: String(FULL_READ_NOTES) });
      ctx.toast(accts.length ? `已排上：读 ${accts.length} 个号的全部笔记（最多 ${FULL_READ_NOTES} 篇），读完这里更新` : "还没有小红书账号");
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  const verdict = (p: PostRow): [string, string] =>
    p.vsUsual == null ? ["gy", "样本不够"] : p.vsUsual >= 3 ? ["or", "爆了"] : p.vsUsual >= 1.3 ? ["ok", "高于平时"] : p.vsUsual <= 0.6 ? ["wn", "低于平时"] : ["gy", "持平"];
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div className="ancb">
        <div className="h"><b>只看 5 个关键数字</b><span>每个对应一个决定 · 完整数据在小红书创作者中心</span></div>
        <div className="ancs">{ANCH.map(([n, t, s, d]) => <div key={n}><i>{n}</i><b>{t}</b><small>{s}</small><em>→ {d}</em></div>)}</div>
      </div>
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        <div className="cth"><span>内容</span><span>赞</span><span>藏</span><span>评</span><span>② 收藏比</span><span>③ 比平时</span><span>④ 变化</span><span>判断</span></div>
        {rows.map((p, i) => {
          const [k, v] = verdict(p);
          return (
            <div key={i} className="ctr" style={{ cursor: "pointer" }} onClick={() => ctx.go({ page: "acct", id: p.accountId, tab: "content" })}>
              <span className="nm"><span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.title || "（无标题）"}</span><small>{p.handle}{p.brief ? " · Loop 发布" : ""} · 读于 {ago(p.readAt)}</small></span>
              <span className="mono">{p.likes ?? "—"}</span><span className="mono">{p.saves ?? "—"}</span><span className="mono">{p.comments ?? "—"}</span>
              <span className="mono">{p.saveRatio ?? "—"}</span>
              <span className={`mono ${p.vsUsual != null && p.vsUsual >= 1.3 ? "upn" : p.vsUsual != null && p.vsUsual <= 0.6 ? "dn" : ""}`}>{p.vsUsual != null ? `×${p.vsUsual}` : "—"}</span>
              <span className="mono">{p.delta != null ? signed(p.delta) : "—"}</span>
              <span><span className={`st ${k}`}>{v}</span></span>
            </div>
          );
        })}
        {rows.length === 0 && <div className="dim" style={{ padding: 18 }}>还没读过数据 · 「读数据」每天 07:30、19:30 跑，也可以在账号的「它在做的事」里点「现在跑一次」</div>}
        <div className="ctf">比平时 = 这条的赞评藏 ÷ 本号其余笔记的中位数 · 读不到的数字显示「—」，不猜 · 每天只读最新 10 篇，更早的保留上次读到的（「读于」是那次的时间）<button className="btn sm" style={{ marginLeft: "auto" }} disabled={busy} title={`把每个号的笔记（最多 ${FULL_READ_NOTES} 篇）都读一遍，比每天的读数据慢得多`} onClick={readAll}>更新全部</button></div>
      </div>
    </div>
  );
}

const KIND_C: Record<string, string> = { publish: "var(--orange)", reply_comments: "var(--blue)", read_stats: "var(--mint)", warmup: "var(--amber)", morning_check: "var(--violet)" };

/** 日历 (prototype `#o-cal`): each account's week — posts, and what Loop runs on its phone. */
function Calendar({ ctx, accounts, tick }: { ctx: Ctx; accounts: AccountView[]; tick: number }) {
  const [off, setOff] = useState(0);
  const [items, setItems] = useState<CalItem[]>([]);
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const from = day0.getTime() + off * 7 * 86_400_000 - ((day0.getDay() + 6) % 7) * 86_400_000;
  useEffect(() => { loop.calendar(from).then(setItems).catch((e) => ctx.toast(String(e), true)); }, [from, tick]);
  const days = Array.from({ length: 7 }, (_, i) => new Date(from + i * 86_400_000));
  const WD = ["日", "一", "二", "三", "四", "五", "六"];
  return (
    <div className="calg">
      <div className="calnote">
        <span>同一部手机上的发布会自动错开 ≥ 20 分钟，夜间休息不跑</span>
        {Object.entries({ publish: "发布", reply_comments: "回评论", read_stats: "读数据", warmup: "养号", morning_check: "晨检" }).map(([k, l]) => <span key={k}><i style={{ background: KIND_C[k] }} />{l}</span>)}
        <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
          <button className="btn sm gh" onClick={() => setOff(off - 1)}>‹ 上周</button>
          <button className="btn sm gh" onClick={() => setOff(0)}>本周</button>
          <button className="btn sm gh" onClick={() => setOff(off + 1)}>下周 ›</button>
        </span>
      </div>
      <div className="c0 hd" style={{ color: "var(--fg3)" }}>账号</div>
      {days.map((d) => <div key={d.getTime()} className={`hd ${d.getTime() === day0.getTime() ? "today" : ""}`}>周{WD[d.getDay()]}<b>{d.getDate()}</b></div>)}
      {accounts.map((a) => (
        <Row key={a.id} a={a} ctx={ctx} days={days} items={items.filter((x) => x.accountId === a.id)} />
      ))}
      {accounts.length === 0 && <div className="c0" style={{ gridColumn: "1 / -1" }}>还没有账号</div>}
    </div>
  );
}

function Row({ a, ctx, days, items }: { a: AccountView; ctx: Ctx; days: Date[]; items: CalItem[] }) {
  const p = ctx.phones.find((x) => x.id === a.phoneId);
  return (
    <>
      <div className="c0" style={{ cursor: "pointer" }} onClick={() => ctx.go({ page: "acct", id: a.id })}>
        <span className="ava" style={{ width: 26, height: 26, fontSize: 11, borderRadius: "50%", background: "linear-gradient(135deg,#d9cbb0,#8c7b62)", color: "#1a160f", display: "grid", placeItems: "center" }}>{a.personaName.slice(0, 1) || "号"}</span>
        <span style={{ minWidth: 0 }}><span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.handle}</span><span className="dim" style={{ fontSize: 11 }}>手机 {p?.name ?? ""}</span></span>
      </div>
      {days.map((d) => {
        const end = d.getTime() + 86_400_000;
        const list = items.filter((x) => x.at >= d.getTime() && x.at < end);
        // Collapse repeated runs of the same kind in a day: 回评论 ×6.
        const groups: { k: string; first: CalItem; n: number }[] = [];
        for (const x of list) {
          const g = x.kind === "publish" ? undefined : groups.find((g) => g.k === x.kind);
          if (g) g.n++;
          else groups.push({ k: x.kind, first: x, n: 1 });
        }
        return (
          <div key={d.getTime()}>
            {groups.map((g, i) => (
              <div key={i} className={`cp2 ${g.first.status === "failed" ? "failed" : g.first.status === "done" || g.first.status === "published" ? "done" : ""}`} style={{ ["--c" as any]: KIND_C[g.k] ?? "var(--blue)" }}
                title={`${g.first.title} · ${g.first.status}`}>
                <small>{hhmm(g.first.at)}{g.n > 1 ? ` ×${g.n}` : ""}{g.first.status === "planned" ? " · 计划" : g.first.status === "scheduled" ? " · 已排期" : g.first.status === "draft" ? " · 待确认" : ""}</small>
                {g.first.kind === "publish" ? g.first.title || "发布" : g.first.title}
              </div>
            ))}
          </div>
        );
      })}
    </>
  );
}

/** 空间商店 (prototype `#spSheet`). A space is only a view: removing it loses nothing. */
export function SpaceStore({ ctx, installed, catalog, onChange, onClose }: {
  ctx: Ctx; installed: string[]; catalog: SpaceDef[]; onChange: (l: string[]) => void; onClose: () => void;
}) {
  const set = async (s: SpaceDef, on: boolean) => {
    try {
      onChange(await loop.setSpace(s.id, on));
      ctx.toast(on ? `已安装「${s.name}」空间 · 已出现在左侧` : `已移除「${s.name}」· 数据都还在`);
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  return (
    <Sheet icon="◆" title="空间" sub="为一个垂直场景打包好的流程和工作台。不装它 Loop 照样能做；装了它，这类事有专属的工作台。" width={860} onClose={onClose}>
      <div className="spc">
        {catalog.map((s) => {
          const on = installed.includes(s.id);
          return (
            <div key={s.id} className={`spo ${on ? "inst" : ""}`}>
              <div className="h">
                <span className="sq" style={{ background: `color-mix(in srgb, ${s.color} 18%, transparent)`, color: s.color }}>{s.short.slice(0, 1)}</span>
                <div><b>{s.name}</b><small>{s.desc}</small></div>
              </div>
              <ul>{s.features.map((f) => <li key={f}>{f}</li>)}</ul>
              {on
                ? <button className="btn sm" onClick={() => set(s, false)}>已安装 · 移除</button>
                : <button className={`btn sm ${s.available ? "pri" : ""}`} disabled={!s.available} onClick={() => set(s, true)}>{s.available ? "安装空间" : "即将推出"}</button>}
            </div>
          );
        })}
      </div>
      <div className="dim" style={{ fontSize: 12, lineHeight: 1.6 }}>空间只是一层视图：它用的流程、账号和记忆是同一套。移除空间不会丢任何数据。</div>
    </Sheet>
  );
}
