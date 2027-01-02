import { representativeTasks } from "../../../shared/representative-tasks";
import { useEffect, useRef, useState } from "react";
import type { Ctx } from "../LoopApp";
import { loop, type AccountView, type AppAbility, type AppKnowledge, type PhoneApp, type PhoneView } from "../api";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";
import { startTeach, useTeach } from "./Teach";
import { UserError } from "./developerMode";

type Props = { ctx: Ctx; phone: PhoneView; app: PhoneApp; accounts: AccountView[]; locale: string; accountId?: string };
const source = { local: "本机学习", public: "公共更新", saved: "自己保存", user: "手动创建", maintainer: "内置", demonstration: "本机示范", exploration: "空闲探索" };

export function AppKnowledgeButton(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="btn sm" onClick={() => setOpen(true)}>应用知识</button>
    {open && <KnowledgeSheet {...props} close={() => setOpen(false)}/>}
  </>;
}

function KnowledgeSheet({ ctx, phone, app, accounts, locale, accountId, close }: Props & { close: () => void }) {
  const [account, select] = useState(accounts.find(a => a.id === accountId)?.id ?? "");
  const [data, show] = useState<AppKnowledge>();
  const [error, fail] = useState("");
  const [result, report] = useState("");
  const [revision, reload] = useState(0);
  const [chosen, choose] = useState<AppAbility>();
  const [busy, setBusy] = useState(false);
  const active = useRef("");
  const teach = useTeach();
  useEffect(() => {
    let live = true;
    show(undefined);
    fail("");
    choose(undefined);
    loop.appKnowledge(phone.id, app, locale, account || undefined)
      .then(info => { if (live) show(info); }, e => { if (live) fail(String(e)); });
    return () => { live = false; };
  }, [phone.id, app.package, app.version, locale, account, revision]);
  useEffect(() => () => {
    if (active.current) void loop.stopDiagnosis(active.current).catch(() => {});
    active.current = "";
  }, []);
  async function verify() {
    if (!data || !chosen || busy) return;
    const id = crypto.randomUUID();
    active.current = id;
    setBusy(true);
    fail("");
    report("");
    try {
      const message = await loop.verifyNavigation(phone.id, data, chosen, id, account || undefined);
      if (active.current !== id) return;
      report(chosen.name + " · " + message);
      reload(n => n + 1);
    } catch (e) { fail(String(e)); }
    finally { active.current = ""; setBusy(false); }
  }
  async function demonstrate() {
    setBusy(true);
    if (await startTeach(ctx, phone.id, app.package, account || undefined)) close();
    else setBusy(false);
  }
  const recent = data?.recent ?? (data && !data.templates && !data.attempts && !data.pages && !data.skills.length
    ? { eligible: 0, completed: 0, tasks: representativeTasks(data.app) } : undefined);
  const verified = data?.skills.filter(s => s.verified).length;
  const pending = data?.skills.filter(s => !s.verified && s.trial).length;
  return <Sheet title="应用知识" sub={[phone.name, app.name || app.package, app.version].filter(Boolean).join(" · ")}
    icon={<Icon name="phone"/>} width={640} onClose={() => { if (!busy) close(); }}
    foot={<>
      {chosen ? <>
        <span className="nt">只读验证「{chosen.name}」，最多 60 秒</span><span className="sp"/>
        {busy ? <button className="btn" onClick={() => loop.stopDiagnosis(active.current).catch(e => fail(String(e)))}>停止复验</button> : <>
          <button className="btn gh" onClick={() => { choose(undefined); fail(""); }}>取消</button>
          <button className="btn pri" onClick={verify}>确认复验</button></>}
      </> : <>
        {!phone.cloud && <button className="btn" disabled={busy || !!teach.phoneId} onClick={demonstrate}>在这部手机示范</button>}
        <span className="sp"/><button className="btn gh" disabled={busy} onClick={close}>返回</button>
      </>}
    </>}>
    <div className="app-knowledge">
      {!!accounts.length && <label>学习范围 <select className="tin" value={account} disabled={busy}
        onChange={e => { report(""); select(e.target.value); }}>
        <option value="">未指定账号的任务</option>
        {accounts.map(a => <option key={a.id} value={a.id}>{a.handle}</option>)}
      </select></label>}
      {error && <div role="alert" className="dgn-err"><UserError error={error} /> <button className="plain" disabled={busy} onClick={() => reload(n => n + 1)}>重新读取</button></div>}
      {result && <div role="status">{result}</div>}
      {!data && !error && <span role="status">正在读取应用知识…</span>}
      {data && <>
        <strong>{verified} 项已验证 · {pending} 项待复验</strong>
        <div>当前版本的页面特征 {data.profiles} 组 · 本机已识别 {data.pages} 个页面、{data.paths} 条路径</div>
        {recent && <div className="knowledge-results">
          <strong>近 30 天独立完成率　{recent.eligible ?
            Math.round(100 * recent.completed / recent.eligible) + "%（" + recent.completed + " / " + recent.eligible + " 次）" : "暂无任务"}</strong>
          <small className="dim">统计当前版本的对话任务。全部操作由已有知识完成且通过核验，才计为独立完成。</small>
          {!!recent.tasks.length && <details key={data.scope}>
            <summary>代表任务已通过 {recent.tasks.filter(t => t.passed > 0).length} / {recent.tasks.length} 类</summary>
            <table><thead><tr><th>任务</th><th>尝试</th><th>核验通过</th><th>独立完成</th></tr></thead>
              <tbody>{recent.tasks.map(t => <tr key={t.name}><td>{t.name}</td><td>{t.tasks || "未尝试"}</td>
                <td>{t.tasks ? t.passed : "—"}</td><td>{t.tasks ? t.independent : "—"}</td></tr>)}</tbody>
            </table>
            <small className="dim">核验通过包含模型协助完成的任务，人工介入仅计入尝试。</small>
          </details>}
        </div>}
        <div>已验证任务模板 {data.templates ? data.covered + " / " + data.templates : "暂无样本"} · 近 30 天流程或片段独立复用 {data.attempts ?
          data.independent + " / " + data.attempts + " 次" : "暂无复用记录"}</div>
        {!data.skills.length && <span className="dim">还没有可用的技能。可以在手机上打开这个应用，示范一次操作。</span>}
        {data.skills.map(s => <article key={s.id + s.version}>
          <div><strong>{s.name}</strong> · {s.steps} 步 · {source[s.source]}
            <small className="dim">{s.verified ? "已验证" : s.trial ? "待复验" : "尚未核验"}
              {s.verifiedApp && " · 验证版本 " + s.verifiedApp}
              {s.verifiedAt && " · 上次检查 " + new Date(s.verifiedAt).toLocaleString()}</small></div>
          {s.trial && <button className="btn sm" disabled={busy || !!chosen} onClick={() => { report(""); fail(""); choose(s); }}>重新验证</button>}
        </article>)}
      </>}
      {chosen && <span role="status">{busy ? "正在核对页面并执行只读导航…" : "请先回到操作起始页。验证会在这部手机上点击导航控件，接管可停止。"}</span>}
    </div>
  </Sheet>;
}
