import { useEffect, useState } from "react";
import { loop, type CodexState } from "../api";
import { getTransport, tauriTransport } from "../transport";
import { Icon } from "./icons";
import "./codexRuntime.css";

const dismissedKey = "loop.codex.dismissed";
const labels = { missing: "未安装", downloading: "下载中", extracting: "解压中", verifying: "验证中", ready: "已就绪", error: "出错" };
const busy = (s: CodexState | null) => !!s && ["downloading", "extracting", "verifying"].includes(s.phase);

/** The workspace hint and both settings entries share the host's installation. */
export function CodexRuntime({ hint = false }: { hint?: boolean }) {
  const [dismissed, setDismissed] = useState(() => hint && localStorage.getItem(dismissedKey) === "1");
  const [state, setState] = useState<CodexState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const desktop = getTransport() === tauriTransport;
  const installing = busy(state);
  useEffect(() => {
    if (!desktop || dismissed || error || (state && !installing)) return;
    let active = true;
    const timer = setTimeout(() => {
      loop.codexStatus().then(next => { if (active) setState(next); })
        .catch(e => { if (active) setError(String(e)); });
    }, installing ? 800 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [desktop, dismissed, error, state, installing]);

  if (!desktop || dismissed || (hint && (!state || state.phase === "ready"))) return null;
  const run = async () => {
    setPending(true);
    try {
      if (state?.path) setState(await loop.codexProbe());
      else {
        if (state && !installing) await loop.codexInstall();
        setState(await loop.codexStatus());
      }
      setError("");
    } catch (e) { setError(String(e)); }
    finally { setPending(false); }
  };
  const status = state ? labels[state.phase] : error ? "读取失败" : "读取中…";
  const detail = state?.phase === "downloading" && state.total
    ? Math.floor(100 * (state.downloaded ?? 0) / state.total) + "%" : state?.version;
  const problem = error || state?.error;
  return <section className={hint ? "codex-runtime codex-hint" : "codex-runtime card set-card"} aria-label="电脑任务运行环境">
    <Icon name="devices" size={19}/>
    <div className="codex-copy">
      <strong>{hint ? "让 Loop 在电脑上处理文件、运行命令" : "电脑任务运行环境 · Codex"}</strong>
      {(!hint || installing) && <span role="status" className={state?.phase === "ready" ? "up" : "dim"}> {status} {detail}</span>}
      {problem ? <div className="down" role="alert">{problem}</div>
        : <small>{hint ? "Codex 单独安装，不会替换桌面版。只聊天或操作手机可以跳过。" : "用于处理本机文件、运行命令。Loop 单独安装 Codex，使用独立的配置目录。"}</small>}
    </div>
    {(!installing || error) && (state || error) && <button className={hint ? "btn sm pri" : "btn sm"} disabled={pending} onClick={run}>
      {pending ? "处理中…" : !state || installing ? "重新读取" : state.path ? "检测 Codex" : problem ? "重试安装" : "安装 Codex"}
    </button>}
    {hint && <button className="btn sm gh" onClick={() => {
      localStorage.setItem(dismissedKey, "1");
      setDismissed(true);
    }}>{installing ? "后台安装" : "暂时跳过"}</button>}
  </section>;
}
