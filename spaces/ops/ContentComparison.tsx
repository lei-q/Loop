import { useEffect, useState } from "react";
import { useViewState, type DistributionCopy, type SpaceAccount, type SpaceProps } from "../sdk";
import { dateTimeLabel } from "./format";

const metrics = ["likes", "comments", "saves"] as const;
type Metric = typeof metrics[number] | "all";
const labels = { all: "总互动", likes: "点赞", comments: "评论", saves: "收藏" };

function byKey(rows: DistributionCopy[], key: (copy: DistributionCopy) => string) {
  const groups = new Map<string, DistributionCopy[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function originals(rows: DistributionCopy[], requested?:string) {
  const sorted = [...rows].sort((a,b) => b.submittedAt - a.submittedAt);
  return [...byKey(sorted, row => row.original.id)].flatMap(([id, copies]) => {
    const platforms = byKey(copies, row => row.platform);
    if (platforms.size < 2 && id !== requested) return [];
    return [{ id, title: copies[0].original.title || "未命名原稿", at: copies[0].submittedAt, platforms }];
  });
}

function summarize(copies: DistributionCopy[], metric: Metric) {
  const values = { likes: 0, comments: 0, saves: 0, all: 0 };
  let count = 0;
  for (const copy of copies) {
    const data = copy.metrics;
    if (!data || copy.pendingVerification || !metrics.every(k => Number.isFinite(data[k]))) continue;
    count++;
    for (const k of metrics) values[k] += data[k];
  }
  values.all = values.likes + values.comments + values.saves;
  return { copies, values, count, amount: count ? values[metric] : null };
}

export function ContentComparison({ analytics, accounts, tick, original }: {
  original?:string;
  analytics: NonNullable<SpaceProps["analytics"]>; accounts: readonly SpaceAccount[]; tick: number;
}) {
  const [groups, setGroups] = useState<ReturnType<typeof originals>>();
  const [failed, setFailed] = useState(false);
  const [retry, refresh] = useState(0);
  const [selected, select] = useViewState("ops.original", original ?? "");
  const [metric, choose] = useViewState<Metric>("ops.content.metric", "all");
  useEffect(() => {
    if (!analytics.distributions) return;
    let current = true;
    analytics.distributions().then(rows => {
      if (current) { setGroups(originals(rows,original)); setFailed(false); }
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [tick, retry, original]);

  if (!analytics.distributions) return <div className="ops-muted">当前版本不支持读取分发记录</div>;
  if (failed) return <div className="ops-empty">分发记录读取失败
    <button className="btn sm" onClick={() => { setFailed(false); refresh(retry + 1); }}>重试</button>
  </div>;
  if (!groups) return <div className="ops-muted">正在读取分发记录…</div>;
  if (selected && selected===original && !groups.some(g=>g.id===selected)) return <div className="ops-empty">
    尚未收到这篇原稿的发布数据，请核对发布记录。
    <button className="btn sm" onClick={()=>refresh(n=>n+1)}>刷新</button>
    <button className="btn sm" onClick={()=>select("")}>查看其他原稿</button>
  </div>;
  const current = groups.find(g => g.id === selected) ?? groups[0];
  if (!current) return <div className="ops-panel ops-empty">
    同一篇原稿通过「分发」提交到至少两个平台后，这里会自动显示对比图。
  </div>;

  const rows = [...current.platforms].map(([platform, copies]) => ({
    platform, account: accounts.find(a => a.platform === platform), ...summarize(copies, metric),
  })).sort((a,b) => (b.amount ?? -1) - (a.amount ?? -1));
  const max = Math.max(1, ...rows.map(row => row.amount ?? 0));
  const shown = metrics.filter(k => metric === "all" || metric === k);

  return <section className="ops-panel ops-content" aria-label="同篇跨平台对比">
    <div className="ops-content-head">
      <h3>同篇跨平台对比</h3>
      <select aria-label="选择分发原稿" value={current.id} onChange={e => select(e.target.value)}>
        {groups.map(g => <option key={g.id} value={g.id}>{g.title} · {dateTimeLabel(g.at)}</option>)}
      </select>
    </div>
    <div className="ops-content-key">
      {(["all", ...metrics] as const).map(k => <button key={k} aria-pressed={metric === k} onClick={() => choose(k)}>
        {k !== "all" && <i data-metric={k}/>}{labels[k]}
      </button>)}
      <small>{rows.length} 个平台 · 各版本最新累计数据</small>
    </div>
    {rows.map(({ platform, account, copies, values, count, amount }) => {
      const name = account?.platformName ?? platform;
      const missing = copies.some(c => c.pendingVerification) ? "待核实" : "暂无作品数据";
      return <details key={platform} className="ops-content-row">
        <summary>
          <span className="ops-content-platform">
            {account?.platformIcon && <img width="32" height="32" src={account.platformIcon} alt=""/>}
            <span><b>{name}</b><small>{copies.length > 1 ? count + " / " + copies.length + " 篇有数据" : copies[0].handle}</small></span>
          </span>
          {amount == null ? <span className="ops-content-missing">{missing}</span> : <>
            <span className="ops-content-plot">
              <span className="ops-content-track" aria-hidden="true">
                {shown.map(k => <i key={k} data-metric={k} style={{width: 100 * values[k] / max + "%"}} />)}
              </span>
              {metric === "all" && <small>{metrics.map(k => <span key={k}>
                <i data-metric={k}/>{labels[k]} {values[k].toLocaleString()}
              </span>)}</small>}
            </span>
            <strong>{amount.toLocaleString()}{count < copies.length && <small>部分数据</small>}</strong>
          </>}
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m3 6 5 5 5-5"/></svg>
        </summary>
        {copies.map(c => <div key={c.taskId} className="ops-copy">
          <span>{c.handle} · {c.title || current.title}</span>
          <small>提交 {dateTimeLabel(c.submittedAt)}</small>
          {c.pendingVerification ? "待核实" : c.metrics ? <>
            <small>更新 {dateTimeLabel(c.metrics.at)}</small>
            <span>{metrics.map(k => labels[k] + " " + c.metrics![k].toLocaleString()).join("　")}</span>
          </> : "暂无作品数据"}
        </div>)}
      </details>;
    })}
  </section>;
}
