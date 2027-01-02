import { useEffect, useRef, useState } from "react";
import { loop, type TextChange, type PhoneApp, type PhoneView } from "../api";
import { listen } from "../transport";
import { UserError } from "./developerMode";
import { Icon } from "./icons";
import { Sheet } from "./Sheet";

const regions = {
  全屏: [0, 0, 100, 100], 上半屏: [0, 0, 100, 50], 下半屏: [0, 50, 100, 100],
  左半屏: [0, 0, 50, 100], 右半屏: [50, 0, 100, 100],
};
const labels = { added: "新增", removed: "消失", changed: "变化" };

export function TextWatch({ phone, app, onClose }: { phone: PhoneView; app: PhoneApp; onClose: () => void }) {
  const [region, setRegion] = useState<keyof typeof regions>("全屏");
  const [seconds, setSeconds] = useState("30");
  const [interval, setIntervalMs] = useState("1000");
  const [until, setUntil] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<TextChange[]>([]);
  const request = useRef("");
  const valid = Number.isInteger(+seconds) && +seconds >= 1 && +seconds <= 3600;
  function stop() {
    const id = request.current;
    request.current = "";
    if (id) void loop.stopDiagnosis(id).catch(() => {});
  }
  useEffect(() => stop, []);
  async function start() {
    if (request.current || !valid) return;
    const id = crypto.randomUUID();
    request.current = id;
    setBusy(true);
    setRows([]);
    setError("");
    setStatus("监测中，显示最近 100 条变化");
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await listen<TextChange[]>("loop://watch/" + id, ({ payload }) => {
        if (request.current === id) setRows(old => [...payload, ...old].slice(0, 100));
      });
      if (request.current !== id) return;
      const summary = await loop.watchApp(phone.id, id, {
        package: app.package, region: regions[region], durationMs: +seconds * 1000,
        intervalMs: +interval, until: until.trim() || undefined,
      });
      if (request.current !== id) return;
      const result = summary.matched ? "已找到目标文字" : until.trim() ? "到时未找到目标文字" : "监测完成";
      setStatus(result + " · 读取 " + summary.frames + " 帧 · " + summary.changes + " 条变化");
    } catch (e) {
      if (request.current === id) { setError(String(e)); setStatus(""); }
    } finally {
      unlisten?.();
      if (request.current === id) { request.current = ""; setBusy(false); }
    }
  }
  return <Sheet icon={<Icon name="phone"/>} title="监测文字" sub={phone.name + " · " + (app.name || app.package)} width={580} onClose={onClose}
    foot={<>
      <span className="sp"/><button className="btn gh" onClick={onClose}>返回</button>
      {busy ? <button className="btn" onClick={() => { stop(); setBusy(false); setStatus("监测已停止"); }}>停止监测</button>
        : <button className="btn pri" disabled={!valid} onClick={start}>开始监测</button>}
    </>}>
    <div className="text-watch">
      <span className="dim">在手机上打开目标应用。接管、切换应用或关闭此窗口会结束监测。</span>
      <fieldset disabled={busy}>
        <label>监测区域<select className="tin" value={region} onChange={e => setRegion(e.target.value as keyof typeof regions)}>
          {Object.keys(regions).map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label>采样间隔<select className="tin" value={interval} onChange={e => setIntervalMs(e.target.value)}>
          {[500, 1000, 2000, 5000].map(ms => <option key={ms} value={ms}>{ms / 1000} 秒</option>)}
        </select></label>
        <label>时限（秒）<input className="tin" type="number" min={1} max={3600} value={seconds} onChange={e => setSeconds(e.target.value)}/></label>
        <label>找到后停止<input className="tin" placeholder="选填，完整匹配文字" value={until} onChange={e => setUntil(e.target.value)}/></label>
      </fieldset>
      {!valid && <span role="alert">请输入 1 至 3600 之间的整数秒数</span>}
      {error && <div role="alert" className="dgn-err"><UserError error={error} /></div>}
      {status && <span role="status">{status}</span>}
      {!!rows.length && <div>{rows.map((item, i) => <article key={i}>
        <time className="dim">{new Date(item.atMs).toLocaleTimeString()}</time>
        <strong>{labels[item.kind]}</strong><span>{item.previous && item.previous + " → "}{item.text}</span>
      </article>)}</div>}
    </div>
  </Sheet>;
}
