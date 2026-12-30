import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, control, Device, KEY } from "./lib/api";
import { DeviceScreen } from "./components/DeviceScreen";
import { BatchPanel } from "./components/BatchPanel";
import { DeviceEditor } from "./components/DeviceEditor";
import { ObservePanel } from "./components/ObservePanel";
import "./DevApp.css";
import { WindowControls } from "./loop/ui/WindowControls";

const QUALITY = {
  grid: { maxSize: 480, bitRate: 800_000, maxFps: 15, label: "流畅（群控墙）" },
  normal: { maxSize: 1024, bitRate: 3_000_000, maxFps: 30, label: "标准" },
  high: { maxSize: 1600, bitRate: 8_000_000, maxFps: 60, label: "高清（单机）" },
} as const;
type Quality = keyof typeof QUALITY;

const name = (d?: Device) => (d ? d.alias || d.model || d.serial : "");

export default function DevApp() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const [sync, setSync] = useState(false);
  const [quality, setQuality] = useState<Quality>("grid");
  const [cols, setCols] = useState(6);
  const [addr, setAddr] = useState("");
  const [msg, setMsg] = useState("");
  const [editing, setEditing] = useState<Device | null>(null);
  const [filter, setFilter] = useState("");
  const [observing, setObserving] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setDevices(await api.listDevices());
    } catch (e) {
      const adb = await api.adbLocation().catch(() => "?");
      setMsg(`获取设备失败：${e}（adb: ${adb}）`);
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    const q = QUALITY[quality];
    api.setMirrorOptions(q.maxSize, q.bitRate, q.maxFps);
  }, [quality]);

  const byId = useMemo(() => new Map(devices.map((d) => [d.serial, d])), [devices]);
  const online = devices.filter((d) => d.online);
  const visible = devices.filter((d) => {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return [d.alias, d.serial, d.model ?? "", d.groupName, ...d.tags].some((s) => s.toLowerCase().includes(f));
  });
  const groups = useMemo(() => {
    const m = new Map<string, Device[]>();
    for (const d of visible) {
      const g = d.groupName || "未分组";
      m.set(g, [...(m.get(g) ?? []), d]);
    }
    return [...m.entries()];
  }, [visible]);

  // Selected + online, in sidebar order. These are what the wall shows and batch ops act on.
  const active = devices.filter((d) => d.online && selected.has(d.serial)).map((d) => d.serial);
  const activeRef = useRef(active);
  activeRef.current = active;
  const syncRef = useRef(sync);
  syncRef.current = sync;

  // Sync control: input on any screen goes to every selected device.
  const targetsFor = (serial: string) => () =>
    syncRef.current ? Array.from(new Set([serial, ...activeRef.current])) : [serial];

  const toggle = (serials: string[], on?: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      const val = on ?? !serials.every((s) => next.has(s));
      serials.forEach((s) => (val ? next.add(s) : next.delete(s)));
      return next;
    });

  // Stop mirroring for deselected devices so they don't keep encoding in the background.
  const prevActive = useRef<string[]>([]);
  useEffect(() => {
    const keep = new Set([...active, ...(focus ? [focus] : [])]);
    prevActive.current.filter((s) => !keep.has(s)).forEach((s) => api.stopMirror(s));
    prevActive.current = [...keep];
  }, [active.join(","), focus]);

  const connect = async () => {
    if (!addr.trim()) return;
    setMsg("连接中…");
    try {
      setMsg(await api.connectRemote(addr));
      setAddr("");
      refresh();
    } catch (e) {
      setMsg(`连接失败：${e}`);
    }
  };

  const toWifi = async (d: Device) => {
    setMsg(`正在把 ${name(d)} 切换为 WiFi 连接…`);
    try {
      setMsg(`已切换为 WiFi：${await api.enableWifi(d.serial)}，现在可以拔掉 USB`);
      refresh();
    } catch (e) {
      setMsg(`切换失败：${e}`);
    }
  };

  const focused = focus ? byId.get(focus) : undefined;

  return (
    <div className="app">
      <WindowControls standalone />
      <aside className="sidebar">
        <div className="brand">Echo Hand <button style={{ marginLeft: 8, fontSize: 11 }} onClick={() => { localStorage.removeItem("loop-dev"); location.reload(); }}>回到 Loop</button></div>
        <div className="connect">
          <input
            value={addr}
            onChange={(e) => setAddr(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && connect()}
            placeholder="IP:端口（WiFi / 云手机）"
          />
          <button onClick={connect}>连接</button>
        </div>
        <input className="filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="搜索别名/分组/标签" />
        <div className="sel-bar">
          <span>在线 {online.length} / {devices.length}</span>
          <button onClick={() => toggle(online.map((d) => d.serial), true)}>全选在线</button>
          <button onClick={() => setSelected(new Set())}>清空</button>
        </div>
        <div className="device-list">
          {groups.map(([g, list]) => (
            <div key={g} className="group">
              <div className="group-head" onClick={() => toggle(list.filter((d) => d.online).map((d) => d.serial))}>
                {g} <span>({list.length})</span>
              </div>
              {list.map((d) => (
                <div
                  key={d.serial}
                  className={`device ${d.online ? "" : "off"} ${focus === d.serial ? "focused" : ""}`}
                  onDoubleClick={() => d.online && setFocus(d.serial)}
                >
                  <input
                    type="checkbox"
                    disabled={!d.online}
                    checked={selected.has(d.serial)}
                    onChange={() => toggle([d.serial])}
                  />
                  <div className="device-main" onClick={() => d.online && toggle([d.serial])}>
                    <div className="device-name">
                      <span className={`dot ${d.online ? "on" : d.state}`} />
                      {name(d)}
                    </div>
                    <div className="device-sub">
                      {d.transport === "tcp" ? "WiFi/远程" : "USB"} · {d.online ? d.serial : d.state}
                    </div>
                  </div>
                  <div className="device-actions">
                    {d.online && <button title="单机操作" onClick={() => setFocus(d.serial)}>⤢</button>}
                    {d.online && <button title="Observe（截图 + UI 树）" onClick={() => setObserving(d.serial)}>👁</button>}
                    {d.online && d.transport === "usb" && <button title="切换为 WiFi 连接" onClick={() => toWifi(d)}>📶</button>}
                    <button title="编辑" onClick={() => setEditing(d)}>✎</button>
                  </div>
                </div>
              ))}
            </div>
          ))}
          {devices.length === 0 && <div className="empty-list">未发现设备。请用 USB 连接并开启 USB 调试，或在上方输入 IP 连接。</div>}
        </div>
      </aside>

      <main className="main">
        <header className="toolbar">
          <label className={`sync ${sync ? "on" : ""}`}>
            <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} />
            同步操作（一控多）
          </label>
          <label>
            画质
            <select value={quality} onChange={(e) => setQuality(e.target.value as Quality)}>
              {Object.entries(QUALITY).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
          </label>
          <label>
            每行
            <input type="range" min={2} max={10} value={cols} onChange={(e) => setCols(+e.target.value)} />
            {cols}
          </label>
          <span className="hint">画质对新开的投屏生效 · 右键 = 返回 · 双击设备名 = 单机放大</span>
          <span className="grow" />
          {msg && <span className="msg" onClick={() => setMsg("")}>{msg}</span>}
        </header>

        {focused ? (
          <div className="focus-view">
            <div className="focus-screen">
              <DeviceScreen serial={focused.serial} targets={targetsFor(focused.serial)} keyboard className="big" />
            </div>
            <div className="focus-side">
              <div className="focus-title">
                <b>{name(focused)}</b>
                <button onClick={() => setFocus(null)}>返回群控墙</button>
              </div>
              <div className="row">
                <button onClick={() => control.send(targetsFor(focused.serial)(), { t: "back" })}>返回</button>
                <button onClick={() => control.send(targetsFor(focused.serial)(), { t: "key", code: KEY.HOME })}>主页</button>
                <button onClick={() => control.send(targetsFor(focused.serial)(), { t: "key", code: KEY.APP_SWITCH })}>多任务</button>
              </div>
              <div className="row">
                <button onClick={() => control.send([focused.serial], { t: "key", code: KEY.VOLUME_UP })}>音量+</button>
                <button onClick={() => control.send([focused.serial], { t: "key", code: KEY.VOLUME_DOWN })}>音量-</button>
                <button onClick={() => control.send([focused.serial], { t: "key", code: KEY.POWER })}>电源</button>
              </div>
              <p className="hint">点击画面后可直接用键盘输入；粘贴（⌘V / Ctrl+V）可发送中文。{sync && " 同步模式开启：操作会同时发给所有已选设备。"}</p>
            </div>
          </div>
        ) : (
          <div className="wall-wrap">
            {active.length === 0 ? (
              <div className="empty">在左侧勾选设备开始投屏</div>
            ) : (
              <div className="wall" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
                {active.map((s) => (
                  <div key={s} className={`tile ${sync ? "sync" : ""}`}>
                    <div className="tile-head" onDoubleClick={() => setFocus(s)}>
                      <span>{name(byId.get(s))}</span>
                      <button onClick={() => setFocus(s)}>⤢</button>
                    </div>
                    <DeviceScreen serial={s} targets={targetsFor(s)} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      <aside className="right">
        <BatchPanel serials={active} label={(s) => name(byId.get(s)) || s} />
      </aside>

      {observing && <ObservePanel serial={observing} onClose={() => setObserving(null)} />}

      {editing && (
        <DeviceEditor
          device={editing}
          onClose={(changed) => {
            setEditing(null);
            if (changed) refresh();
          }}
        />
      )}
    </div>
  );
}
