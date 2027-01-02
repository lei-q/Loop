import { useEffect, useRef, useState } from "react";
import { listen } from "../transport";
import { loop, UpdateState } from "../api";
import { Logo } from "./Logo";
import { Sheet } from "./Sheet";
import { UserError } from "./developerMode";

/** Live update state (`loop://update` events from the background checker). */
export function useUpdate(): [UpdateState | null, (s: UpdateState) => void] {
  const [s, setS] = useState<UpdateState | null>(null);
  useEffect(() => {
    loop.updateState().then(setS).catch(() => {});
    const un = listen<UpdateState>("loop://update", (e) => setS(e.payload));
    return () => { un.then((u) => u()).catch(() => {}); };
  }, []);
  return [s, setS];
}

/**
 * New version dialog. 「更新」downloads in the background and installs once Loop is idle
 * (no phone running a skill, nobody taking over), then restarts — no installer window.
 */
const mb = (n: number | null | undefined) => (n == null ? "—" : `${(n / 1048576).toFixed(1)} MB`);

/** Download progress: bar, percentage, MB, speed, and 取消. */
export function UpdateProgress({ s }: { s: UpdateState }) {
  const [speed, setSpeed] = useState<number | null>(null);
  const prev = useRef<{ t: number; b: number } | null>(null);
  useEffect(() => {
    if (s.downloaded == null) return;
    const now = Date.now();
    if (prev.current && now > prev.current.t) {
      const v = ((s.downloaded - prev.current.b) / (now - prev.current.t)) * 1000;
      if (v >= 0) setSpeed((old) => (old == null ? v : old * 0.7 + v * 0.3));
    }
    prev.current = { t: now, b: s.downloaded };
  }, [s.downloaded]);
  const pct = s.progress != null ? Math.round(s.progress * 100) : null;
  const left = speed && s.total && s.downloaded != null && speed > 0 ? Math.max(0, Math.round((s.total - s.downloaded) / speed)) : null;
  return (
    <div className="upd-prog">
      <div className="bar"><div className={pct == null ? "ind" : ""} style={pct != null ? { width: `${pct}%` } : undefined} /></div>
      <div className="meta">
        <b className="mono">{pct != null ? `${pct}%` : "下载中…"}</b>
        <span className="mono dim">{mb(s.downloaded)}{s.total ? ` / ${mb(s.total)}` : ""}</span>
        {speed != null && speed > 0 && <span className="mono dim">{mb(speed)}/s</span>}
        {left != null && <span className="dim">约 {left >= 60 ? `${Math.ceil(left / 60)} 分钟` : `${left} 秒`}</span>}
        <span style={{ flex: 1 }} />
        <button className="btn sm gh" onClick={() => loop.updateCancel()}>取消</button>
      </div>
    </div>
  );
}

export function UpdateDialog({ s, onClose }: { s: UpdateState; onClose: () => void }) {
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setErr(null);
    loop.updateConfirm().catch((e) => setErr(String(e)));
  };
  const p = s.phase;
  return (
    <Sheet icon={<Logo size={18} />} title={`Loop ${s.version ?? ""} 可以更新了`} sub={`当前版本 ${s.current}`} width={560} onClose={onClose}
      foot={<>
        <span className="nt">
          {p === "available" && "下载在后台进行；等手机上没有任务时自动安装并重启，不用你操作"}
          {p === "downloading" && "下载完成后，等手机都空闲时自动安装"}
          {p === "ready" && (s.waiting ? `已下载好 · 在等：${s.waiting}` : "已下载好 · 等手机都空闲时自动安装")}
          {p === "installing" && "正在安装，Loop 马上重启"}
        </span>
        <span className="sp" />
        {p === "available" ? <>
          <button className="btn gh" onClick={onClose}>以后再说</button>
          <button className="btn pri" onClick={go}>更新</button>
        </> : p === "ready" ? <>
          <button className="btn gh" onClick={() => loop.updateCancel()}>不装了</button>
          <button className="btn" title="不等了：正在做的事停下，重启后从断点继续；接管中的手机交还给 Loop" onClick={() => loop.updateNow().catch((e) => setErr(String(e)))}>现在安装</button>
          <button className="btn pri" onClick={onClose}>好的</button>
        </> : <button className="btn" onClick={onClose}>{p === "downloading" ? "后台下载" : "好的"}</button>}
      </>}
    >
      <div style={{ whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.7, color: "var(--fg2)" }}>{s.notes?.trim() || "修复问题，提升稳定性。"}</div>
      {p === "downloading" && <UpdateProgress s={s} />}
      {(err || s.error) && <div style={{ color: "var(--red)", fontSize: 12 }}><UserError error={err || s.error} /></div>}
    </Sheet>
  );
}
