import { useState } from "react";
import { loop, type PhoneApp } from "../api";
import platforms from "../platforms.json";

export function platformName(id: string) {
  return platforms.find(p => p.id === id)?.name ?? id.replace(/^app:/, "");
}

export function platformBadge(id: string) {
  return id === "xhs" ? "书" : platformName(id).slice(0, 1);
}

export function PlatformPicker({ phone, value, change }: { phone: string; value: string; change: (id: string) => void }) {
  const [apps, setApps] = useState<PhoneApp[]>([]);
  const [note, setNote] = useState("");
  const other = !value || value.startsWith("app:");
  const load = async () => {
    setNote("正在读取手机应用…");
    try {
      const list = (await loop.phoneApps(phone)).filter(a => !platforms.some(p => p.package === a.package));
      setApps(list);
      setNote(list.length ? "" : "未找到其他应用，请检查手机连接和安装状态");
    } catch (e) { setNote(String(e)); }
  };
  return <div className="social-picker">
    <select className="tin" aria-label="社媒平台" value={other ? "" : value} onChange={e => {
      change(e.target.value);
      if (!e.target.value && phone) void load();
    }}>
      {platforms.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      <option value="" disabled={!phone}>其他平台 · 从手机选择</option>
    </select>
    {other && <><select className="tin" aria-label="手机应用" value={value} onChange={e => change(e.target.value)}>
      <option value="">选择已安装的社媒应用</option>
      {apps.map(a => <option key={a.package} value={`app:${a.package}`}>{a.name} · {a.package}</option>)}
    </select><button className="btn sm" onClick={load}>刷新</button>{note && <small>{note}</small>}</>}
  </div>;
}
