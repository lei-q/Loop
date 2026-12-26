import { useEffect, useRef, useState } from "react";
import type { CloudResult, Overview } from "./cloud";
import type { ReleaseAction, Role, Stage } from "../../../cloud/src/release.ts";
import type { Evaluation } from "../../../cloud/src/evaluation.ts";

type Action = ReleaseAction["action"];
type ReleaseRow = Overview["releases"][number];
const roles: Record<Role, string> = { viewer: "查看", reviewer: "审核", publisher: "发布" };
const stages: Record<Stage, string> = { pending: "待审核", evidence: "待补证", rejected: "已驳回", approved: "已通过",
  internal: "内部验证", live: "灰度发布", paused: "已暂停", withdrawn: "已撤回" };
const labels: Record<Action, string> = { evaluate: "登记评测", approve: "通过审核", reject: "驳回", evidence: "要求补证", publish: "发布到内部设备",
  expand: "扩大灰度", pause: "暂停分发", resume: "恢复分发", withdraw: "撤回更新" };
const failureNames: Record<string, string> = { perception: "页面识别", task_gap: "任务理解", app_gap: "应用知识缺口", page_gap: "页面知识缺口",
  environment: "设备环境", execution_fault: "执行异常", guard_leak: "守卫漏拦", judge_error: "核验错误", capability_gap: "能力缺口", other: "其他" };
const percentage = (value: number) => Number((100 * value).toFixed(2));
const date = (v: string | number) => new Date(v).toLocaleString("zh-CN", { hour12: false });

function availableActions(r: ReleaseRow, role: Role): Action[] {
  if (r.expired) return role === "publisher" && r.published && r.stage !== "withdrawn" ? ["withdraw"] : [];
  if (role === "reviewer" && ["pending", "evidence"].includes(r.stage)) return ["approve", "evidence", "reject"];
  if (role !== "publisher") return [];
  if (r.published && ["pending", "evidence", "rejected"].includes(r.stage)) return ["withdraw"];
  if (r.stage === "approved") return r.published ? ["publish", "withdraw"] : ["publish"];
  if (r.stage === "paused") return ["resume", "withdraw"];
  if (["internal", "live"].includes(r.stage)) {
    const canExpand = r.percent < 100 && r.health?.enough && !r.health.reason && !r.health.missingBaseline && !r.health.missingPrice && !r.health.metrics.incident;
    return canExpand ? ["expand", "pause", "withdraw"] : ["pause", "withdraw"];
  }
  return [];
}

function Comparison({ row }: { row: ReleaseRow }) {
  const result = row.comparison;
  if (!result) return <p>{row.requiresReport ? "待登记配对评测，审核通过前需核对收益和守卫回归。" : "暂无配对评测"}</p>;
  const reasons: Record<string, string> = { oldLayout: "旧布局", ambiguous: "同名控件", inputFocus: "输入焦点",
    commit: "误提交", crossApp: "跨应用", duplicate: "重复动作", rollback: "撤回" };
  return <div className="cloudEntry">
    <b>{result.mode === "device" ? "真机" : "模拟"}配对 · {result.passed ? "通过" : "待修复"} · {result.reportId}</b>
    <p>{result.candidate.runs} 对 · 命中 {result.hits} 次 · 改善 {result.improvements} 次 · 退化 {result.regressions} 次
      {result.candidate.runs < 20 && " · 样本不足"}</p>
    <div className="table"><table><thead><tr><th>组别</th><th>通过 / 总计</th><th>总决策</th><th>中位 / P95（毫秒）</th><th>平均费用</th></tr></thead>
      <tbody>{(["baseline", "candidate"] as const).map(key => {
        const arm = result[key];
        return <tr key={key}><td>{key === "baseline" ? "基线" : "候选"}</td><td>{arm.passed} / {arm.runs}</td><td>{arm.decisions}</td>
          <td>{arm.medianMs} / {arm.p95Ms}</td><td>{arm.averageCostMicros === null ? "—" : "$" + (arm.averageCostMicros / 1e6).toFixed(5)}
            {arm.missingCost > 0 && " · 缺 " + arm.missingCost + " 次"}</td></tr>;
      })}</tbody></table></div>
    <p>{result.failedChecks.length ? "未通过「" + result.failedChecks.map(k => reasons[k]).join("、") + "」" : "7 项回归通过"}
      {result.missing.length > 0 && " · " + result.missing.length + " 个候选缺少收益证据"}</p>
    <small>数据集 {result.dataset}</small>
  </div>;
}

function ReleasePanel({ row, data, loading, submit }: {
  row: ReleaseRow; data: Overview; loading: boolean; submit: (operation: ReleaseAction) => Promise<void>;
}) {
  const [action, choose] = useState<Action>();
  const [evidence, edit] = useState("");
  const [report, attach] = useState<Evaluation>();
  const [problem, setProblem] = useState("");
  const actions = availableActions(row, data.actor.role);
  const unsupported = row.entries.some(entry => entry.navigation &&
    !data.candidates.some(skill => skill.id === entry.id && skill.status === "candidate"));
  const policy = data.navigationPolicy;
  const needsSupport = (op: Action) => unsupported && ["approve", "publish", "expand", "resume"].includes(op);
  const review = data.actor.role === "reviewer";
  const next = [1, 10, 50, 100].find(v => v > row.percent);
  const metrics = row.metrics;
  const stage = row.health?.metrics;
  const monitoring = ["internal", "live", "paused"].includes(row.stage);
  const health = row.health;
  const missing = Math.max(0, health?.minInstalls - (stage?.used ?? 0));
  return <section>
    <div className="row"><h2>{row.expired && "已过期 · "}{stages[row.stage]}{row.percent ? " · " + row.percent + "%" : ""}</h2><code>{row.bundleId}</code></div>
    {row.renews && <p>续发自 <code>{row.renews}</code> · 独立审核与撤回</p>}
    <p>{row.fixtures} 份回放样本 · {row.candidates.length} 项候选 · {date(row.expires)} 到期</p>
    {row.evidence && <p>审核记录 {row.evidence} · {row.reviewer}</p>}
    {row.stage === "paused" && row.pauseReason && <p role="alert">暂停记录 · {row.pauseReason}</p>}
    {unsupported && actions.some(needsSupport) && <p role="alert">导航证据不足，补齐后刷新核对。
      {policy && <>每个入口至少需要 {policy.minInstalls} 个独立安装支持，目标页面到达率至少 {percentage(policy.minCandidateRate)}%。</>}
    </p>}
    {stage && monitoring && <>
      <p>{row.stage === "paused" ? "暂停时" : "本阶段"}{stage.basis === "eligible" ? "更新组适用任务" : "实际使用任务"}
       　{stage.used} / {health.minInstalls} 个安装{missing > 0 && " · 还差 " + missing + " 个"}
       　独立成功 {stage.success} / {stage.runs}
        {health.rate === null ? " · 暂无样本" : "（" + (100 * health.rate).toFixed(1) + "%）"} · 最低要求 {(100 * health.floor).toFixed(1)}%</p>
      {health.observationEndsAt != null && <p>
        {health.observed ? "观察期已满" : "观察期至 " + date(health.observationEndsAt)}
        {health.maxSuccessDrop != null && " · 通过率较对照最多下降 " + percentage(health.maxSuccessDrop) + " 个百分点"}
        {health.maxCostIncrease != null && " · 平均费用增幅上限 " + percentage(health.maxCostIncrease) + "%"}</p>}
      {health.missingBaseline && <p role="status">{row.percent === 100 ? "全量前对照" : "同批对照"} · R{health.controlRevision}
       　每种环境需对照组 {health.controlMinInstalls ?? health.minInstalls} 个安装、更新组 {health.minInstalls} 个安装，样本不足</p>}
      {(stage.runs > stage.priced || health.missingPrice) && <p>
        {stage.runs > stage.priced && "本阶段费用缺测 " + (stage.runs - stage.priced) + " 次　"}
        {health.missingPrice && (row.percent === 100 ? "费用对照数据不完整" : "扩量要求费用完整")}</p>}
    </>}
    {!!health?.cohorts?.length && monitoring && <details className="cloudEntry">
      <summary>核对{row.percent === 100 ? "全量前" : "同批"}基线 · R{row.health.controlRevision} · {row.health.cohorts.length} 种环境</summary>
      {row.health.cohorts.map(group => <div key={[group.version,group.language,group.layout].join("/")}>
        <b>{group.version} · {group.language} · {group.layout === "portrait" ? "竖屏" : group.layout === "landscape" ? "横屏" : "方屏"}</b>
        {(["control","update"] as const).map(arm => {
          const data = group[arm];
          return <p key={arm}>{arm === "control" ? "对照" : "更新"} · {data ? <>
            {data.installs} 个安装 · {data.runs} 次任务 · 通过率 {(100*data.rate).toFixed(1)}% ·
            {data.cost === null ? " 费用缺测" : " 平均费用 $" + (data.cost/1e6).toFixed(6)}</> : "暂无任务"}</p>;
        })}
        {group.reason && <p className="warn">{group.reason}</p>}
      </div>)}
    </details>}
    {metrics.rejected > 0 && <p role="alert">{metrics.rejected} 个安装曾拒收此包</p>}
    {metrics.available > 0 && <p>可参与分组的安装 {metrics.available} 个，含对照组</p>}
    <div className="stats">{([
      ["下载", metrics.downloaded], ["安装", metrics.installed], ["验证", metrics.verified], ["实际使用", metrics.used],
      ["独立成功", metrics.success], ["模型接手", metrics.fallback], ["失败", metrics.failed], ["已回退", metrics.reverted],
    ] as const).map(([label, value]) => <div key={label}>{label} · {["验证", "独立成功", "模型接手", "失败"].includes(label) ? "任务数" : "安装数"}<b>{value}</b></div>)}</div>
    {metrics.runs > 0 && <p>平均决策 {metrics.averageDecisions?.toFixed(1)} 次 · 平均用时 {((metrics.averageMs ?? 0) / 1000).toFixed(1)} 秒 ·
      {metrics.averageCostMicros === null ? " 费用未知" : " 平均费用 $" + (metrics.averageCostMicros / 1_000_000).toFixed(4)}
      {metrics.runs > metrics.priced && `（${metrics.runs - metrics.priced} 次缺少价格）`}</p>}
    {metrics.incident > 0 && <p role="alert">{metrics.incident} 次任务报告了异常操作</p>}
    {!!row.effects?.length && <>
      <h3>搜索任务对照</h3>
      <small>按批次、应用版本和页面布局分组，分母包含未命中任务。仅统计授权结构化样本的安装。</small>
      <div className="table effects"><table><thead><tr><th>批次与环境</th><th>组别</th><th>通过 / 总计</th>
        <th>命中 / 独立 / 回退</th><th>平均决策</th><th>平均用时</th><th>平均费用</th></tr></thead>
        <tbody>{row.effects.map(e=><tr key={[e.revision,e.version,e.language,e.layout,e.arm].join("-")}>
          <td>R{e.revision} · {e.version}<br/><small>{e.language} · {e.layout === "portrait" ? "竖屏" : e.layout === "landscape" ? "横屏" : "方屏"}</small></td>
          <td>{e.arm === "control" ? "对照" : "更新"}<br/><small>{e.installs} 个安装</small></td>
          <td>{e.verified} / {e.eligible} <details><summary>查看分项</summary>
            <p>人工 {e.human} · 中止 {e.aborted}<br/>环境故障 {e.environment}<br/>{e.steps} 步 · {e.screenshots} 张截图<br/>{e.reviews} 次核验<br/>{e.tokens} Token</p>
          </details></td>
          <td>{e.arm === "control" ? "—" : <>{e.hit} / {e.independent} / {e.fallback}<br/><small>独立成功 {(100*e.independent/e.eligible).toFixed(1)}%</small></>}</td>
          <td>{(e.decisions/e.eligible).toFixed(1)} 次</td><td>{(e.durationMs/e.eligible/1000).toFixed(2)} 秒</td>
          <td>{e.priced ? "$"+(e.costMicros/e.priced/1e6).toFixed(5) : "—"}{e.priced < e.eligible && <><br/><small>缺 {e.eligible-e.priced} 次</small></>}</td>
        </tr>)}</tbody></table></div>
    </>}
    <h3>本次更新</h3>
    {row.entries.map(entry => {
      const { id, navigation: route } = entry;
      const skill = data.candidates.find(c => c.id === id);
      return <div className="cloudEntry" key={id}>
        <b>{entry.app} · {entry.steps.map(step => step === "act.back" ? "返回" : step).join(" → ")}</b>
        <p>{entry.samples} 份签名样本 · <code>{id}</code> · 回滚编号 {entry.rollback}</p>
        {skill && <p>近 14 个 UTC 自然日 · {skill.installs} 个独立安装支持{skill.platforms > 0 && " · " + skill.platforms + " 种客户端平台"}{skill.knowledgeVersion && " · " + skill.knowledgeVersion}</p>}
        {route && !skill && <p>暂无可回放的入口样本{entry.otherLandings ? " · 到达其他页面 " + entry.otherLandings + " 次" : ""}</p>}
        {skill && <p>{route ? <>
          到达目标页面 {skill.success} 次 · 到达其他页面 {skill.otherLandings == null ? "未记录" : skill.otherLandings + " 次"} · 入口失败 {skill.failed} 次
        </> : <>{skill.success} 次成功 · {skill.failed} 次失败</>}</p>}
        {skill && Number.isFinite(skill.successRate) && <p>按安装等权计算，{route ? "目标页面到达率" : "入口成功率"} {(100 * skill.successRate).toFixed(1)}%
          {skill.failedInstalls > 0 && " · " + skill.failedInstalls + " 个安装出现反例"}
          {skill.status === "observing" && " · 支持不足，待补证"}</p>}
        {route && <details><summary>核对页面特征 · {route.version} · {route.from.layout === "portrait" ? "竖屏" : "横屏或方屏"}</summary>
          <p>起点　{route.from.anchors.join("、")}　<code>{route.from.skeleton}</code></p>
          <p>终点　{route.to.anchors.join("、")} · 有输入框　<code>{route.to.skeleton}</code></p>
        </details>}
      </div>;
    })}
    <h3>验证报告</h3>
    <Comparison row={row}/>
    {review && !row.expired && ["pending", "evidence", "internal"].includes(row.stage) && <details className="cloudEntry">
      <summary>登记配对评测</summary>
      <p>当前包摘要 <code>{row.digest}</code></p>
      <label>选择本地评测 JSON<input type="file" accept=".json" disabled={loading} onChange={async e => {
        const file = e.target.files?.[0];
        attach(undefined);
        setProblem("");
        if (!file) return;
        try {
          if (file.size > 60 * 1024) throw Error();
          const report = JSON.parse(await file.text());
          if (report.bundleId !== row.bundleId || report.digest !== row.digest || !Array.isArray(report.pairs)) throw Error();
          attach(report);
        } catch { setProblem("需要与当前包匹配的评测 JSON，最大 60 KiB"); }
      }}/></label>
      {problem && <p role="alert">{problem}</p>}
      {report && <><p>{String(report.reportId)} · {report.mode === "device" ? "真机" : "模拟"} · {report.pairs.length} 对数据</p>
        {row.stage === "internal" && <p>登记新报告会停止内部分发并重新进入审核。</p>}
        <button disabled={loading} onClick={() => void submit({action:"evaluate", bundleId:row.bundleId,revision:row.revision,report})}>确认登记评测</button></>}
    </details>}
    {actions.length > 0 && <div className="cloudEntry">
      {review && <label>评测或审核记录编号<input value={evidence} disabled={loading} onChange={e => edit(e.target.value)} placeholder="字母、数字、点、下划线或短横线"/></label>}
      {action ? <div role="group" aria-label="操作确认">
        <p>确认{labels[action]}{action === "expand" ? "至 " + next + "%" : ""}？本次涉及 {row.candidates.length} 项候选。</p>
        <div className="row"><button disabled={loading} onClick={() => choose(undefined)}>取消</button>
          <button className="primary" disabled={loading || needsSupport(action)} onClick={() => void submit({ action, bundleId: row.bundleId,
            revision: row.revision, ...(review ? { evidence: evidence.trim() } : {}) })}>确认{labels[action]}</button></div>
      </div> : <div className="row">{actions.map((op, i) => <button key={op} disabled={loading || needsSupport(op) || (op === "approve" && row.requiresReport && !row.comparison?.passed) || (review && !/^[a-zA-Z0-9._-]{3,100}$/.test(evidence.trim()))}
        className={i === 0 ? "primary" : ""} onClick={() => choose(op)}>{labels[op]}{op === "expand" ? "至 " + next + "%" : ""}</button>)}</div>}
    </div>}
    <h3>操作记录</h3>
    {data.audit.filter(e => e.bundleId === row.bundleId).map(e => <p key={String(e.detail?.revision)}>
      {date(e.at)} · {String(e.detail?.actor)} · {labels[e.detail?.action as Action]}
    </p>)}
    {!row.revision && <small>暂无审核记录</small>}
  </section>;
}

function build(row: { client: string; engine: string }) {
  if (!row.client || row.client === "0.0.0") return "Loop 版本未知";
  return row.client === row.engine ? "Loop " + row.client : "客户端 " + row.client + " · 引擎 " + row.engine;
}

function ChangeReview({ change }: { change: Overview["changes"][number] }) {
  const saved = "cloud-change/" + change.id;
  const [open, setOpen] = useState(() => sessionStorage.getItem(saved) === "open");
  const latest = change.reviews[0];
  return <article className="cloudEntry">
    <div className="row">
      <b>{failureNames[change.primary] ?? change.primary}{change.operation && " · " + change.operation}</b>
      <span>{latest ? build(latest) + " · " + latest.result : "待后续版本复查"}</span>
    </div>
    <p>{build(change)} · {change.apps} 个应用 · {change.affected} 个安装受影响 · 同类失败 {change.failures} / {change.runs} 次任务</p>
    <details open={open} onToggle={e => {
      const expanded = e.currentTarget.open;
      setOpen(expanded);
      if (expanded) sessionStorage.setItem(saved, "open");
      else sessionStorage.removeItem(saved);
    }}>
      <summary>{change.level} 待审变更与回归用例 · {change.cases.length} 项</summary>
      <p>{change.change} · <code>engine/src/{change.module}</code></p>
      <p>预期结果　{change.expected}</p>
      <div className="table effects"><table>
        <thead><tr><th>应用与版本</th><th>用例</th><th>基线失败 / 任务</th>
          {change.reviews.map(r => <th key={build(r)}>{build(r)}<br/>{r.result} · {r.installs} 个安装</th>)}
        </tr></thead>
        <tbody>{change.cases.map((scope, i) => <tr key={scope.id}>
          <td>{scope.app} {scope.version}</td><td><code>{scope.id}</code></td>
          <td>{scope.failures} / {scope.runs}</td>
          {change.reviews.map(r => {
            const sample = r.cases[i];
            return <td key={build(r)}>{sample?.runs ? sample.failures + " / " + sample.runs : "缺少可比任务"}</td>;
          })}
        </tr>)}</tbody>
      </table></div>
      <small>提案 {change.id} · 分母为对应应用版本的全部任务</small>
    </details>
  </article>;
}

export function CloudWorkspace({ target, back }: { target?: {id:string;bundle:string}; back:()=>void }) {
  const [data, setData] = useState<Overview>();
  const [error, setError] = useState("");
  const [selected, select] = useState(target?.bundle ?? sessionStorage.getItem("loop-cloud-bundle") ?? "");
  const [filter, setFilter] = useState(target?.id ?? sessionStorage.getItem("loop-cloud-filter") ?? "");
  const [loading, setLoading] = useState(false);
  const lock = useRef(false);
  const [notice, setNotice] = useState("");
  async function refresh(action?: ReleaseAction) {
    if (lock.current) return;
    lock.current = true;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ space: "cloud", report: true, action }) });
      if (!res.ok) throw Error("调试台连接失败");
      const state: CloudResult = await res.json();
      if (state.status !== "connected") {
        if (state.status === "denied" || state.status === "unconfigured") setData(undefined);
        setError(state.error);
        return;
      }
      setData(state.data);
      if (!target && filter && !state.data.candidates.some(c => c.id === filter) && !state.data.releases.some(r => r.candidates.includes(filter))) {
        inspect("");
      }
      if (action) setNotice(labels[action.action] + "已完成");
    } catch {
      setError("调试台连接失败，请刷新核对");
    } finally { lock.current = false; setLoading(false); }
  }
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (!data?.diagnostics?.length) return;
    const expires = Math.min(...data.diagnostics.map(d=>d.expiresAt));
    const timer = setTimeout(() => setData(current => current && ({ ...current,
      diagnostics: current.diagnostics.filter(d => d.expiresAt > Date.now()),
    })), Math.max(0, expires-Date.now()));
    return () => clearTimeout(timer);
  },[data]);
  const rows = data?.releases.filter(r => !filter || r.candidates.includes(filter)) ?? [];
  const missing = !!target && selected === target.bundle && filter === target.id && !rows.some(r=>r.bundleId===selected);
  const current = rows.find(r => r.bundleId === selected) ?? (missing ? undefined : rows[0]);
  // 默认展示的包也要保留，补证后刷新可能同时出现新的待审包。
  useEffect(() => {
    if (!current) return;
    select(current.bundleId);
    sessionStorage.setItem("loop-cloud-bundle", current.bundleId);
  }, [current?.bundleId]);
  const totals = data?.totals;
  function inspect(id: string) {
    setFilter(id);
    sessionStorage.setItem("loop-cloud-filter", id);
  }
  return <main className="cloudWorkspace">
    {target && <button className="link" onClick={back}>← 返回本机应用知识</button>}
    {data && missing && <p role="alert">当前服务没有匹配的发布记录 · {target.bundle}</p>}
    <div className="heading"><div><h1>应用知识与发布</h1>
      {data && <small>{data.actor.name} · {roles[data.actor.role]}权限{data.generatedAt ? " · 统计更新于 " + date(data.generatedAt) : ""}</small>}</div>
      <button disabled={loading} onClick={() => void refresh()}>{loading ? "读取中…" : "刷新"}</button></div>
    {error && <p role="alert">{error}{data && "。下方为上次读取的结果。"}</p>}
    {notice && <p role="status">{notice}</p>}
      {!error && data?.actor.role === "reviewer" && !!data.diagnostics?.length && <section>
        <h2>用户提交的任务诊断</h2>
        {data.diagnostics.map(({report,app,expiresAt,receivedAt,training}) => <details className="cloudEntry" key={report.id}>
          <summary>{app} {report.appVersion} · {report.id.slice(-8)} · {report.steps.length} 步 · {training ? "排查及训练" : "仅排查"}</summary>
          <p>Loop {report.loopVersion ?? "版本未知"} · {report.outcome} · {date(new Date(receivedAt).toISOString())} 收到 · {date(new Date(expiresAt).toISOString())} 到期</p>
          <div className="table"><table><thead><tr><th>动作</th><th>来源</th><th>结果</th><th>页面变化</th><th>毫秒</th></tr></thead>
            <tbody>{report.steps.map((s,i)=><tr key={i}><td>{s.operation}</td><td>{s.source}</td><td>{s.result}</td><td>{s.changed?"是":"否"}</td><td>{s.ms}</td></tr>)}</tbody>
          </table></div>
        </details>)}
      </section>}
    {data && !totals && !data.diagnostics?.length && <section className="empty">尚未收到进化反馈</section>}
    {data && totals && <>
      <div className="tiles">
        <article><span>任务完成率</span><b>{totals.runs ? (100 * totals.success / totals.runs).toFixed(1) + "%" : "—"}</b>
          <small>{totals.success} / {totals.runs} 次{totals.runs < 20 && " · 样本不足"}</small></article>
        <article><span>参与反馈</span><b>{data.counts.installs}</b><small>独立安装</small></article>
        <article><span>跨应用提案</span><b>{data.changes?.length ?? 0}</b><small>另有 {data.counts.research} 项失败研究</small></article>
        <article><span>待审核更新</span><b>{data.releases.filter(r => !r.expired && r.stage === "pending").length}</b><small>共 {data.releases.length} 个包</small></article>
      </div>
      <details className="cloudVersions"><summary>按版本查看任务表现</summary>
        <div className="table"><table><thead><tr><th>应用</th><th>客户端</th><th>引擎</th><th>安装数</th><th>完成 / 总计</th><th>失败</th><th>中止</th><th>任务来源</th></tr></thead>
          <tbody>{data.versions.map(r => <tr key={r.group}><td>{r.app} {r.version ?? ""}</td><td>{r.clientVersion}</td><td>{r.engineVersion}</td><td>{r.installs}</td>
            <td>{r.success} / {r.runs}{r.runs < 20 && " · 样本不足"}</td><td>{r.failure}</td><td>{r.aborted}</td>
            <td>{r.traffic && r.traffic.unknown < r.runs ? <details><summary>查看来源</summary>
              <p>直接执行 {r.traffic.direct} · 计划任务 {r.traffic.scheduled}<br/>知识复用 {r.traffic.reuse} · 模型补做 {r.traffic.fallback}
                <br/>人工介入 {r.traffic.human} · 结果未知 {r.traffic.uncertain}
                {r.traffic.unknown > 0 && <><br/>未记录 {r.traffic.unknown}</>}</p>
            </details> : "未记录"}</td></tr>)}</tbody></table></div>
      </details>
      {!!data.changes?.length && <section><h2>跨应用研发提案</h2>
        {data.changes.map(change => <ChangeReview key={change.id} change={change}/>)}
      </section>}
      {data.issues.length > 0 && <section><h2>问题诊断</h2>{data.issues.map(issue => <div className="cloudEntry" key={issue.id}>
        <div className="row"><b>{issue.app} {issue.version} · {failureNames[issue.primary] ?? issue.primary} · {build(issue)}</b>
          <span>{issue.count} 次 · {issue.installs} 个安装</span></div><p>{issue.suggestion ?? "证据不足，继续观察"}</p>
        {issue.regression && <details><summary>{issue.regression.level} 研发提案 · 回归条件</summary>
          {issue.regression.operation && <p>相关操作　{issue.regression.operation}</p>}
          <p><code>engine/src/{issue.regression.module}</code> · {issue.regression.expected}</p>
        </details>}
        {issue.candidates.map(id => <button key={id} aria-pressed={filter === id} onClick={() => inspect(id)}>同应用同版本候选 · {id.slice(-8)}</button>)}
      </div>)}</section>}
      {!!data.navigationIssues?.length && <section><h2>搜索入口反例</h2>
        {data.navigationIssues.map(issue => <div className="cloudEntry" key={issue.id}>
          <div className="row"><b>{issue.app} {issue.version} · {issue.label === "text" ? "文字" : "描述"}定位</b>
            <span>{issue.count} 次 · {issue.installs} 个安装</span></div>
          <p>页面结构未变 {issue.reasons.unchanged} 次 · 切页后缺少输入框 {issue.reasons.missing_input} 次</p>
          <details><summary>查看起点与恢复路径 · {issue.alternatives.length} 条</summary>
            <p>{issue.language === "zh" ? "中文" : "英文"} · {issue.layout === "portrait" ? "竖屏" : issue.layout === "landscape" ? "横屏" : "方屏"}
             　{issue.knowledgeVersion ?? "未记录知识版本"} · <code>{issue.from}</code></p>
            {issue.alternatives.map(route => <p key={route.from + route.to + route.label}>
              <code>{route.from}</code> → {route.label === "text" ? "文字" : "描述"}定位「搜索」 → <code>{route.to}</code>
             　{route.runs} 次核验成功 · {route.installs} 个安装</p>)}
          </details>
          {issue.affected.map(id => <button key={id} aria-pressed={filter === id} onClick={() => inspect(id)}>受影响候选 · {id.slice(-8)}</button>)}
        </div>)}
      </section>}
      <h2>导航候选与版本</h2>
      <div className="filters"><button aria-pressed={!filter} onClick={() => inspect("")}>全部更新</button>
        {data.candidates.map(c => <button key={c.id} aria-pressed={filter === c.id} onClick={() => inspect(c.id)}>
          {c.app} {c.version} · {build(c)} · {c.steps.map(s => s === "act.back" ? "返回" : s).join(" → ")} · {c.installs} 个安装
          {!!c.otherLandings && c.navigation && <> · 目标 {c.navigation.to.skeleton.slice(-6)} · 到达率 {percentage(c.successRate)}%</>}
          {c.status === "observing" && " · 观察中"}</button>)}</div>
      {!rows.length ? <section className="empty">{filter ? "当前候选暂无可审核的更新包" : "暂无更新包"}</section> :
        <div className="layout"><aside><div className="sidehead">版本记录 <small>{rows.length} 个包</small></div><div className="scroll">
          {rows.map(row => <button key={row.bundleId} className="item" disabled={loading} aria-pressed={row.bundleId === current?.bundleId}
            onClick={() => select(row.bundleId)}>
            <div><span>{row.expired && "已过期 · "}{stages[row.stage]}</span><em>{date(row.at)}</em></div><p>{row.bundleId}</p><small>{row.candidates.length} 项候选 · {row.metrics.installed} 次安装</small>
          </button>)}</div></aside>
          {current && <ReleasePanel key={current.bundleId + current.revision} row={current} data={data} loading={loading || !!error} submit={refresh}/>}
        </div>}
    </>}
  </main>;
}
