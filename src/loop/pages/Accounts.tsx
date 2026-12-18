import { platformBadge, platformName } from "../ui/Platform";
import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { AccountDetail, AccountView, ago, fans, hhmm, loop, signed, skillTitle, STATUS } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "../ui/Dropdown";
import { Screen } from "../ui/Screen";
import { registerStage } from "../ui/stage";
import { TakeoverControls } from "../ui/NavBar";
import { PhoneTools, TAKEOVER_HINT, useClipKeys, useDropToPhone, useIdleRelease } from "../ui/Clip";
import { RemoveSheet, Rename } from "../ui/Manage";
import { AssignedPanel } from "../ui/Assigned";

const TABS: [string, string][] = [["ov", "概况"], ["content", "内容"], ["jobs", "交代的事"], ["mem", "人设与记忆"]];
const KIND: Record<string, string> = { rule: "规矩", audience: "观众", pattern: "规律", lesson: "教训" };
const SRC: Record<string, string> = { you: "你说", data: "数据", loop: "Loop" };

/** 账号 (UI_SPEC §6): grouped list on the left, one account's home on the right. */
export function Accounts({ ctx, id, tab, tick }: { ctx: Ctx; id?: string; tab?: string; tick: number }) {
  const [list, setList] = useState<AccountView[]>([]);
  const [d, setD] = useState<AccountDetail | null>(null);
  const [t, setT] = useState(tab ?? "ov");
  const [removing, setRemoving] = useState(false);
  const cur = id ?? list[0]?.id;
  useEffect(() => { loop.accounts().then(setList); }, [tick]);
  useEffect(() => { if (cur) loop.account(cur).then(setD).catch((e) => ctx.toast(String(e), true)); }, [cur, tick]);
  useEffect(() => { if (tab) setT(tab); }, [tab]);
  const groups = new Map<string, AccountView[]>();
  list.forEach((a) => groups.set(a.personaName || "未分组", [...(groups.get(a.personaName || "未分组") ?? []), a]));
  const a = d?.account;
  const phone = ctx.phones.find((p) => p.id === a?.phoneId);
  const reload = () => cur && loop.account(cur).then(setD);
  const rename = async (handle: string) => {
    try { await loop.renameAccount(cur!, handle); ctx.toast(`已改名为「${handle}」`); loop.accounts().then(setList); reload(); ctx.refresh(); }
    catch (e) { ctx.toast(String(e), true); throw e; }
  };
  const pending = d ? (d.contents.filter((c) => c.status === "draft").length) : 0;
  return (
    <div className="acctpage">
      <aside className="acctlist">
        {[...groups].map(([g, xs]) => (
          <div key={g}>
            <div className="grp">{g}</div>
            {xs.map((x) => (
              <div key={x.id} className={`a ${x.id === cur ? "on" : ""}`} onClick={() => ctx.go({ page: "acct", id: x.id })}>
                <div className="ava">{x.personaName.slice(0, 1) || "号"}<span className="pf">{platformBadge(x.platform)}</span></div>
                <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 13 }}>{x.handle}</div><div className="dim" style={{ fontSize: 11 }}>{platformName(x.platform)}{x.followers != null && ` · ${fans(x.followers)} 粉丝`}</div></div>
                {x.needsYou > 0 && <span className="badge">{x.needsYou}</span>}
              </div>
            ))}
          </div>
        ))}
        {list.length === 0 && <div className="empty-state">还没有账号</div>}
        <button className="addp" onClick={() => ctx.addAccount()}>＋ 添加账号<small>放进一部手机 · 填人设</small></button>
      </aside>
      <div className="page">
        {!a || !d ? <div className="dim">选一个账号</div> : (
          <>
            <div className="row2">
              <div className="ava" style={{ width: 40, height: 40, fontSize: 16 }}>{a.personaName.slice(0, 1) || "号"}<span className="pf">{platformBadge(a.platform)}</span></div>
              <div><h2 className="h2"><Rename value={a.handle} save={rename} title="点击修改账号名" /></h2><div className="dim" style={{ fontSize: 12 }}>◆ 社媒运营 · {platformName(a.platform)} · 手机 {phone?.name ?? a.phoneId}</div></div>
              <span style={{ flex: 1 }} />
              {a.status !== "ok" && <span className={`st ${a.status}`}>{a.statusNote || (a.status === "new" && a.platform !== "xhs" ? "已绑定" : STATUS[a.status])}</span>}
              {a.status === "paused" && <button className="btn sm pri" onClick={async () => { try { await loop.resumeAccount(a.id); ctx.toast(`${a.handle} 已恢复 · 排着的事会接着做`); reload(); loop.accounts().then(setList); ctx.refresh(); } catch (e) { ctx.toast(String(e), true); } }}>恢复这个号</button>}
              <button className="btn sm" onClick={() => ctx.go({ page: "chat", id: a.id })}>在对话里聊它</button>
              <button className="btn sm gh danger" onClick={() => setRemoving(true)}>移除账号</button>
            </div>
            {removing && (
              <RemoveSheet kind="account" id={a.id} name={a.handle} toast={ctx.toast} onClose={() => setRemoving(false)}
                onDone={() => { loop.accounts().then((l) => { setList(l); ctx.go({ page: "acct", id: l.find((x) => x.id !== a.id)?.id }); }); ctx.refresh(); }} />
            )}
            <div className="tabs">
              {TABS.filter(([k]) => a.platform === "xhs" || k !== "content").map(([k, l]) => <button key={k} className={t === k ? "on" : ""} onClick={() => setT(k)}>{l}{k === "content" && pending > 0 && <span className="badge">{pending}</span>}</button>)}
            </div>
            {(t === "ov" || (t === "content" && a.platform !== "xhs")) && <Overview ctx={ctx} d={d} phoneSerial={phone?.serial} />}
            {t === "content" && a.platform === "xhs" && <ContentTab ctx={ctx} d={d} reload={reload} />}
            {t === "jobs" && <AssignedPanel ctx={ctx} accountId={a.id} tick={tick} />}
            {t === "mem" && <MemoryTab ctx={ctx} d={d} reload={reload} />}
          </>
        )}
      </div>
    </div>
  );
}

function Overview({ ctx, d, phoneSerial }: { ctx: Ctx; d: AccountDetail; phoneSerial?: string }) {
  const a = d.account!;
  const posts = d.snapshot?.posts ?? [];
  const engagement = posts.reduce((s, p) => s + (p.likes ?? 0) + (p.comments ?? 0) + (p.saves ?? 0), 0);
  // This mirror is the phone's big screen while the page is open: taking over happens here,
  // and the dock thumbnail of the same phone just flashes it.
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => (stage.current ? registerStage(a.phoneId, stage.current) : undefined), [a.phoneId]);
  const taken = ctx.taken.includes(a.phoneId);
  useClipKeys(ctx, phoneSerial, taken);
  useDropToPhone(ctx, a.phoneId, taken, stage);
  useIdleRelease(ctx, a.phoneId, taken);
  const toggle = async () => {
    try {
      await loop.takeover(a.phoneId, !taken);
      ctx.toast(taken ? "已交还给 Loop · 它从安全点继续" : TAKEOVER_HINT);
      ctx.refresh();
    } catch (e) { ctx.toast(String(e), true); }
  };
  return (
    <div className="ov">
      <div>
        <div ref={stage} className={`phone ${taken ? "taken" : ""}`} style={{ width: 252 }}><div className="scr">{phoneSerial && <Screen serial={phoneSerial} interactive={taken} cloud={ctx.phones.find((x) => x.id === a.phoneId)?.cloud} quality={ctx.phones.find((x) => x.id === a.phoneId)?.quality} />}</div></div>
        <div className="row2" style={{ marginTop: 10 }}>
          <button className={`btn sm ${taken ? "pri" : "or"}`} onClick={toggle}>{taken ? "交还给 Loop" : "接管"}</button>
          {d.runs.length > 0 && <button className="btn sm" onClick={() => ctx.trace(d.runs[d.runs.length - 1].id)}>看每一步</button>}
        </div>
        {taken && phoneSerial && <div style={{ marginTop: 8, width: 252 }}><TakeoverControls serial={phoneSerial} cloud={ctx.phones.find((x) => x.id === a.phoneId)?.cloud} /></div>}
        {taken && phoneSerial && <div style={{ marginTop: 6, width: 252 }}><PhoneTools ctx={ctx} serial={phoneSerial} name={ctx.phones.find((x) => x.id === a.phoneId)?.name ?? a.handle} phoneId={a.phoneId} taken /></div>}
      </div>
      <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
        {a.platform === "xhs" ? <div className="kpis">
          <div className="card kpi"><div className="v">{fans(a.followers)}</div><div className="l">粉丝 <span className={a.delta && a.delta > 0 ? "up" : "down"}>{signed(a.delta)}</span></div></div>
          <div className="card kpi"><div className="v">{posts.length}</div><div className="l">最近笔记</div></div>
          <div className="card kpi"><div className="v">{engagement}</div><div className="l">赞评藏合计</div></div>
        </div> : <div className="dim">已绑定{platformName(a.platform)}账号。发帖前请在左侧手机画面确认登录身份。</div>}
        <div className="card" style={{ padding: "12px 16px" }}>
          <h4 className="h4">今天做了什么</h4>
          <div className="log">
            {[...d.runs].reverse().slice(0, 12).map((r) => (
              <div key={r.id} className="r" onClick={() => ctx.trace(r.id)} style={{ cursor: "pointer" }}>
                <span className="mono dim">{hhmm(r.startedAt ?? r.plannedAt)}</span>
                <span>{skillTitle(r.skillId)}</span>
                <span className={r.status === "failed" ? "down" : "dim"}>{r.status === "done" ? "完成" : r.status === "failed" ? `失败：${(r.error ?? "").slice(0, 40)}` : r.status === "queued" ? "排队中" : r.status === "running" ? "进行中" : r.status === "waiting" ? "等你" : r.status}</span>
                <span className="mono dim2">{r.steps} 步</span>
              </div>
            ))}
            {d.runs.length === 0 && <div className="dim">这 7 天还没有运行记录</div>}
          </div>
          {a.platform === "xhs" && <div className="src">数据每天 07:30、19:30 更新{a.followersAt ? ` · 上次 ${ago(a.followersAt)}` : ""}</div>}
        </div>
      </div>
    </div>
  );
}

function ContentTab({ ctx, d, reload }: { ctx: Ctx; d: AccountDetail; reload: () => void }) {
  const a = d.account!;
  const [brief, setBrief] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<Record<string, { title: string; body: string; at: string }>>({});
  const drafts = d.contents.filter((c) => c.status === "draft" && c.title);
  const upcoming = d.contents.filter((c) => c.status === "scheduled");
  const pick = async () => {
    const r = await open({ multiple: true, filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp"] }] });
    if (r) setFiles(Array.isArray(r) ? r : [r]);
  };
  const write = async () => {
    setBusy(true);
    try {
      const r = await loop.newPost(a.id, brief, files);
      ctx.toast(`Loop 写好了 · ¥${(r.costCny ?? 0).toFixed(3)}`);
      setBrief(""); setFiles([]); reload();
    } catch (e) { ctx.toast(String(e), true); } finally { setBusy(false); }
  };
  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">最近内容 · 比平时</h4>
        <div className="posts">
          <div className="p h"><span>标题</span><span>赞</span><span>藏</span><span>评</span><span>比平时</span></div>
          {(d.snapshot?.posts ?? []).map((p, i) => (
            <div key={i} className="p"><span>{p.title || <span className="dim">（无标题）</span>}</span><span className="mono">{p.likes ?? "—"}</span><span className="mono">{p.saves ?? "—"}</span><span className="mono">{p.comments ?? "—"}</span>
              <span className="mono">{d.vsUsual[i]?.ratio != null ? `×${d.vsUsual[i].ratio}` : "—"}</span></div>
          ))}
          {!d.snapshot && <div className="dim">还没读过数据</div>}
        </div>
        {d.snapshot && <div className="src">读于 {ago(d.snapshot.at)} · 比平时 = 这条的赞评藏 ÷ 其余笔记的中位数</div>}
      </div>
      {drafts.map((c) => {
        const draftId = (d as any).draftIds?.[c.id];
        const e = edit[c.id] ?? { title: c.title, body: c.body, at: "" };
        return (
          <div key={c.id} className="card" style={{ padding: "14px 16px" }}>
            <h4 className="h4">文案等你确认 · {c.media.length} 张图</h4>
            <div className="form">
              <label>标题（≤ 20 字）<input value={e.title} maxLength={20} onChange={(x) => setEdit({ ...edit, [c.id]: { ...e, title: x.target.value } })} /></label>
              <label>正文<textarea rows={8} value={e.body} onChange={(x) => setEdit({ ...edit, [c.id]: { ...e, body: x.target.value } })} /></label>
              <label>发布时间（留空 = 尽快，同一部手机自动错开 20 分钟）<input type="time" value={e.at} onChange={(x) => setEdit({ ...edit, [c.id]: { ...e, at: x.target.value } })} /></label>
              <div className="row2">
                <ConfirmPost ctx={ctx} contentId={c.id} draftId={draftId} title={e.title} body={e.body} at={e.at} orig={c} reload={reload} />
                <button className="btn gh" onClick={async () => { await loop.cancelPost(c.id); reload(); }}>不发了</button>
              </div>
            </div>
          </div>
        );
      })}
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">接下来要发的</h4>
        {upcoming.map((c) => (
          <div key={c.id} className="row2" style={{ padding: "6px 0" }}>
            <span className="mono">{hhmm(c.plannedAt)}</span><span>{c.title}</span><span className="dim">{c.media.length} 张</span><span style={{ flex: 1 }} />
            <button className="btn sm gh" onClick={async () => { await loop.cancelPost(c.id); reload(); }}>取消</button>
          </div>
        ))}
        {upcoming.length === 0 && <div className="dim">没有排期</div>}
      </div>
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">发一条</h4>
        <div className="form">
          <div className="row2"><button className="btn" onClick={pick}>选图片</button><span className="dim">{files.length ? `${files.length} 张：${files.map((f) => f.split("/").pop()).join("、")}` : "最多 18 张"}</span></div>
          <label>想写什么（一句话就行）<input value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="比如：周末带娃去公园" /></label>
          <div><button className="btn pri" disabled={busy || files.length === 0} onClick={write}>{busy ? "Loop 在写…" : "让 Loop 写文案"}</button></div>
        </div>
      </div>
    </div>
  );
}

function ConfirmPost({ ctx, contentId, title, body, at, orig, reload }: { ctx: Ctx; contentId: string; draftId?: string; title: string; body: string; at: string; orig: any; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      const today = await loop.today();
      const draft = today.drafts.find((x) => x.kind === "caption" && x.context?.content_id === contentId);
      if (!draft) throw new Error("找不到这条文案的草稿");
      let when: number | undefined;
      if (at) {
        const [h, m] = at.split(":").map(Number);
        const t = new Date(); t.setHours(h, m, 0, 0);
        if (t.getTime() < Date.now()) t.setDate(t.getDate() + 1);
        when = t.getTime();
      }
      const r = await loop.confirmPost(draft.id, title !== orig.title ? title : undefined, body !== orig.body ? body : undefined, when);
      ctx.toast(`排好了 · ${new Date(r.plannedAt).toLocaleTimeString().slice(0, 5)} 发布${r.slippedMs > 60000 ? `（顺延 ${Math.round(r.slippedMs / 60000)} 分钟）` : ""}`);
      reload(); ctx.refresh();
    } catch (e) { ctx.toast(String(e), true); } finally { setBusy(false); }
  };
  return <button className="btn pri" disabled={busy} onClick={go}>{busy ? "推素材到手机…" : "确认，排进日程"}</button>;
}

function MemoryTab({ ctx, d, reload }: { ctx: Ctx; d: AccountDetail; reload: () => void }) {
  const a = d.account!;
  const [name, setName] = useState(d.persona?.name ?? "");
  const [voice, setVoice] = useState(d.persona?.voice ?? "");
  const [rules, setRules] = useState<string>((d.persona?.rules ?? []).join("；"));
  const [bio, setBio] = useState<string>(d.persona?.bio ?? "");
  const [goal, setGoal] = useState<string>(d.persona?.goal ?? "");
  // Loop may have changed it in 对话: show what is saved now.
  useEffect(() => {
    setName(d.persona?.name ?? ""); setVoice(d.persona?.voice ?? ""); setRules((d.persona?.rules ?? []).join("；"));
    setBio(d.persona?.bio ?? ""); setGoal(d.persona?.goal ?? "");
  }, [JSON.stringify(d.persona)]);
  const [add, setAdd] = useState("");
  const [kind, setKind] = useState("rule");
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, alignItems: "start" }}>
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">人设</h4>
        <div className="form">
          <label>名字<input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>一句话性格<input value={voice} onChange={(e) => setVoice(e.target.value)} placeholder="比如：记录孩子和生活的日常，语气温柔随和" /></label>
          <label>底线（用；分开）<input value={rules} onChange={(e) => setRules(e.target.value)} placeholder="比如：不露脸；10 万粉前不接商单" /></label>
          <label>目标<input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="比如：半年做到 1 万粉，接母婴好物推广" /></label>
          <label>人物背景<textarea className="bio" value={bio} onChange={(e) => setBio(e.target.value)} placeholder="她是谁、住在哪、做什么、有什么故事。回评论、写文案时都会参考。也可以在「对话」里说「给 @账号 写一份人物背景」" /></label>
          <div><button className="btn pri" onClick={async () => { await loop.setPersona(a.id, name, voice, rules.split(/[;；]/).map((x) => x.trim()).filter(Boolean), bio, goal); ctx.toast("人设已保存"); reload(); }}>保存</button></div>
        </div>
      </div>
      <div className="card mem" style={{ padding: "14px 16px" }}>
        <h4 className="h4">它记住的</h4>
        {d.memories.map((m) => (
          <div key={m.id} className="m">
            <span className="tag">{KIND[m.kind] ?? m.kind} · {SRC[m.source] ?? m.source}</span>
            <span style={{ fontSize: 12.5 }}>{m.text}</span>
            <button className="btn sm gh" onClick={async () => { await loop.deleteMemory(m.id); reload(); }}>删除</button>
          </div>
        ))}
        {d.memories.length === 0 && <div className="dim">还没有。确认或改回复、在操作轨迹里标「这一步不对」都会让它记住。</div>}
        <div className="row2" style={{ marginTop: 10 }}>
          <Dropdown size="sm" value={kind} onChange={setKind} items={[{ value: "rule", label: "规矩" }, { value: "audience", label: "观众" }, { value: "lesson", label: "教训" }]} />
          <input style={{ flex: 1 }} value={add} onChange={(e) => setAdd(e.target.value)} placeholder="告诉它一件事" />
          <button className="btn sm" disabled={!add.trim()} onClick={async () => { await loop.addMemory(a.id, kind, add.trim()); setAdd(""); reload(); }}>记下</button>
        </div>
      </div>
    </div>
  );
}
