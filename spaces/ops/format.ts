export const hhmm = (t: number | null | undefined) => {
  if (!t) return "—";
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
export const fans = (n: number | null | undefined) => (n == null ? "—" : n >= 10000 ? `${(n / 10000).toFixed(2).replace(/\.?0+$/, "")} 万` : n.toLocaleString("en-US"));
export const signed = (n: number | null | undefined) => (n == null ? "—" : n === 0 ? "0" : n > 0 ? `+${n.toLocaleString("en-US")}` : `−${Math.abs(n).toLocaleString("en-US")}`);
export const schedText = (s: string) => {
  const m = s.replace(/ jitter .*/, "");
  if (m === "manual" || !m) return "交代时才做";
  if (m.startsWith("every ")) return `每 ${m.slice(6).replace("h", " 小时").replace("m", " 分钟")}`;
  if (m.startsWith("at ")) return `每天 ${m.slice(3).split(",").join("、")}`;
  return s;
};
export const TRUST: Record<string, string> = { confirm: "每条先给我看", sample: "抽查 20%", auto: "放心交给它" };
export const STATUS: Record<string, string> = { hot: "互动上升", bad: "异常", paused: "已暂停", need: "等你", ok: "正常", new: "养号期" };
export const ago = (t: number) => {
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  if (m < 1440) return `${Math.round(m / 60)} 小时前`;
  if (m < 10080) return `${Math.round(m / 1440)} 天前`;
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};
export const dateTimeLabel = (t: number | null | undefined) => {
  if (!t) return "时间待定";
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(t)}`;
};
