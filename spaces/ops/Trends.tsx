import { useId, useState } from "react";
import type { SpaceAccount } from "../sdk";
import { signed } from "./format";

type Series = readonly (number | null)[];

export function total(values: Series) {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((sum, n) => sum + n, 0) : null;
}

export function tone(n: number | null) {
  return !n ? "" : n > 0 ? "up" : "down";
}

function chart(data: Series, width: number, height: number) {
  const known = data.filter((n): n is number => n != null);
  if (known.length < 2) return null;
  const lo = Math.min(...known), hi = Math.max(...known);
  const points = data.map((v, i) => v == null ? null : {
    x: i * width / (data.length - 1),
    y: hi === lo ? height / 2 : (hi - v) * height / (hi - lo),
  });
  const line = points.map((p, i) => !p ? "" : (points[i - 1] ? "L" : "M") + p.x + " " + p.y).join("");
  return { points, line, lo, hi, change: known[known.length - 1] - known[0] };
}

export function Spark({ data = [] }: { data?: Series }) {
  const c = chart(data, 80, 20);
  if (!c) return <span className="dim">—</span>;
  const label = "近 7 天粉丝 " + data.map(n => n ?? "无数据").join("、");
  return <svg className={"ops-spark " + tone(c.change)} viewBox="-2 -2 84 24" role="img" aria-label={label}>
    <title>{label}</title>
    <path d={c.line} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/>
    {c.points.map((p, i) => p && !c.points[i+1] && <circle key={i} cx={p.x} cy={p.y} r="2" fill="currentColor"/>)}
  </svg>;
}

export function Audience({ accounts, compare }: { accounts: readonly SpaceAccount[]; compare?: () => void }) {
  const fill = useId();
  const [hover, setHover] = useState<number | null>(null);
  const measured = accounts.filter(a => a.followers != null);
  const deltas = measured.map(a => a.delta).filter(n => n != null);
  const delta = total(deltas);
  const labels = Array.from({ length: 7 }, (_, i) => {
    const day = new Date();
    day.setDate(day.getDate() - 6 + i);
    return i === 6 ? "今天" : day.getMonth() + 1 + "/" + day.getDate();
  });
  // Keep the same accounts in every point so a new account doesn't look like growth.
  const series = labels.map((_, i) => {
    const values = measured.map(a => a.trend?.[i] ?? null);
    return values.includes(null) ? null : total(values);
  });
  const c = chart(series, 600, 92);
  const followers = total(measured.map(a => a.followers));
  const active = hover != null && c ? hover : null;
  return <section className="ops-audience">
    <div className="ops-audience-head">
      <div>
        <span>手机端粉丝总量{measured.length < accounts.length && " · " + measured.length + " 个账号有数据"}</span>
        <strong>{followers?.toLocaleString() ?? "—"}</strong>
      </div>
      <div>
        <span>近 24 小时净增{deltas.length < accounts.length && " · " + deltas.length + " 个账号"}</span>
        <strong className={tone(delta)}>{signed(delta)}</strong>
      </div>
      {compare && <button className="ops-link ops-content-link" onClick={compare}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M2 2v12M5 4h8M5 8h5M5 12h7"/>
        </svg>
        同篇跨平台对比
      </button>}
    </div>
    {c ? <div className="ops-graph" onMouseLeave={() => setHover(null)} onBlur={() => setHover(null)}>
      <div className="ops-axis" aria-hidden="true">
        {c.hi === c.lo ? <span style={{top:"46%"}}>{c.hi.toLocaleString()}</span> : <>
          <span style={{top:0}}>{c.hi.toLocaleString()}</span>
          <span style={{top:"92%"}}>{c.lo.toLocaleString()}</span>
        </>}
      </div>
      <svg viewBox="0 0 600 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id={fill} gradientUnits="userSpaceOnUse" x2="0" y2="100">
          <stop stopColor="currentColor" stopOpacity=".24"/>
          <stop offset="1" stopColor="currentColor" stopOpacity=".01"/>
        </linearGradient></defs>
        {[0,46,92].map(y => <path key={y} d={"M0 " + y + "H600"} stroke="var(--line)" strokeDasharray="4 4"/>)}
        {c.points.map((p, i) => {
          const prev = c.points[i-1];
          return p && prev && <polygon key={i} points={prev.x+","+prev.y+" "+p.x+","+p.y+" "+p.x+",100 "+prev.x+",100"} fill={"url(#"+fill+")"}/>;
        })}
        <path d={c.line} fill="none" stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round"/>
      </svg>
      {labels.map((label, i) => {
        const point = c.points[i];
        const value = series[i]?.toLocaleString() ?? "暂无数据";
        return <button key={i} aria-label={label + " 粉丝 " + value}
          onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onClick={() => setHover(i)}>
          {point && <i style={{top: point.y + "%"}}/>}
          {active === i && <b style={{top: point && point.y < 45 ? "65%" : "10%"}}>{value}</b>}
          <span>{label}</span>
        </button>;
      })}
    </div> : <div className="ops-muted">暂无可对比的 7 天总趋势</div>}
  </section>;
}
