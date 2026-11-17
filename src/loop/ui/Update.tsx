import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { loop, UpdateState } from "../api";
import { Logo } from "./Logo";
import { Sheet } from "./Sheet";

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
export function UpdateDialog({ s, onClose }: { s: UpdateState; onClose: () => void }) {
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setErr(null);
    loop.updateConfirm().catch((e) => setErr(String(e)));
  };
  const p = s.phase;
  return (
    <Sheet icon={<Logo size={18} />} title={`Loop ${s.version ?? ""} 可以更新了`} sub={`当前 ${s.current} · 来自 ${s.source === "gitee" ? "Gitee（国内）" : "GitHub"}`} width={560} onClose={onClose}
      foot={<>
        <span className="nt">
          {p === "available" && "下载在后台进行；等手机上没有任务时自动安装并重启，不用你操作"}
          {p === "downloading" && `正在下载 ${Math.round((s.progress ?? 0) * 100)}%`}
          {p === "ready" && "已下载好 · 等手机都空闲时自动安装"}
          {p === "installing" && "正在安装，Loop 马上重启"}
        </span>
        <span className="sp" />
        {p === "available" ? <>
          <button className="btn gh" onClick={onClose}>以后再说</button>
          <button className="btn pri" onClick={go}>更新</button>
        </> : <button className="btn" onClick={onClose}>好的</button>}
      </>}
    >
      <div style={{ whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.7, color: "var(--fg2)" }}>{s.notes?.trim() || "修复问题，提升稳定性。"}</div>
      {p === "downloading" && <div style={{ height: 4, borderRadius: 2, background: "var(--panel2)", overflow: "hidden" }}><div style={{ height: "100%", width: `${(s.progress ?? 0) * 100}%`, background: "var(--mint)", transition: "width .3s" }} /></div>}
      {(err || s.error) && <div style={{ color: "var(--red)", fontSize: 12 }}>{err || s.error}</div>}
    </Sheet>
  );
}
