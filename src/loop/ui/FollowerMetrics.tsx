import { followerProgress } from "../operations";

const number = (n: number) => n.toLocaleString("zh-CN");

export function FollowerGoal({ goal, followers }: { goal?: string; followers: number | null }) {
  const value = followerProgress(goal, followers);
  if (!value) return null;
  const { target, remaining, percent } = value;
  const status = remaining > 0 ? "还差 " + number(remaining) : remaining < 0 ? "已超出 " + number(-remaining) : "已达成";
  return <div className="follower-goal">
    <div><strong>{percent}</strong><small>{status}</small></div>
    <progress aria-label="粉丝目标进度" aria-valuetext={`${percent}，${status}`}
      value={Math.min(target, value.followers)} max={target}/>
    <small>{number(value.followers)} / {number(target)} 粉丝</small>
  </div>;
}

/** Missing days occupy their own slot and break the line. */
export function FollowerTrend({ data }: { data: (number | null)[] }) {
  const measured = data.filter((n): n is number => n != null);
  if (measured.length < 2) return <span className="roster-trend dim" aria-label="趋势数据不足">—</span>;
  const lo = Math.min(...measured), hi = Math.max(...measured);
  const change = measured[measured.length - 1] - measured[0];
  const points = data.map((n, i) => n == null ? null : {
    x: 2 + i * 60 / (data.length - 1),
    y: hi === lo ? 11 : 20 - (n - lo) / (hi - lo) * 18,
  });
  const line = points.map((p,i) => p ? (points[i-1] ? "L" : "M") + p.x + " " + p.y : "").join(" ");
  const label = "近 7 天粉丝，" + data.map(n => n == null ? "缺测" : number(n)).join("、");
  return <svg className="follower-trend" width="64" height="22" viewBox="0 0 64 22"
    role="img" aria-label={label} data-direction={change > 0 ? "up" : change < 0 ? "down" : "flat"}>
    <title>{label}</title>
    <path d={line} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/>
    {points.map((p,i) => p && !points[i+1] && <circle key={i} cx={p.x} cy={p.y} r="1.9" fill="currentColor"/>)}
  </svg>;
}
