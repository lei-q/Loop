import { useEffect, useRef, useState } from "react";
import { loop, type SmaEnvState, type SmaSpec, type SmaTool } from "../api";
import type { Ctx } from "../LoopApp";
import { getTransport, listen, tauriTransport } from "../transport";
import { Sheet } from "./Sheet";
import { UserError } from "./developerMode";

const steps: Record<string, string> = {
  plugin: "准备 SMA 插件",
  python: "安装 Python", node: "安装 Node.js 和 npm", java: "安装 JDK",
  check: "检查本机环境", venv: "创建 Python 独立环境", sma: "安装 SMA 和 Python 依赖",
  appium: "安装 Appium", driver: "安装 UiAutomator2 驱动", verify: "验证已安装的组件",
};
const labels: Record<SmaTool, string> = {
  python: "Python", wheel: "SMA 安装包", sma: "sma_autoui", node: "Node.js", npm: "npm",
  appium: "Appium", driver: "UiAutomator2", java: "Java", adb: "adb",
};
/** 全局只订阅一次，关闭弹窗和切换页面都不影响安装。 */
export function useSmaEnv(adbPhase?: string) {
  const [state, setState] = useState<SmaEnvState>();
  const [specs, setSpecs] = useState<SmaSpec[]>([]);
  const [error, setError] = useState("");
  const desktop = getTransport() === tauriTransport;
  useEffect(() => {
    loop.smaSpecs().then(setSpecs).catch(() => {});
  }, [desktop]);
  useEffect(() => {
    if (!desktop) return;
    let active = true;
    const receive = (next: SmaEnvState) => {
      if (!active) return;
      setState(old => old && old.revision > next.revision ? old : next);
      setError("");
    };
    const sub = listen<SmaEnvState>("loop://sma-env", e => receive(e.payload));
    sub.then(async () => {
      if (!active) return;
      const current = await loop.smaEnvState();
      receive(current);
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; sub.then(stop => stop()).catch(() => {}); };
  }, [desktop]);
  const checkedAdb = useRef(false);
  // adb 可能在 SMA 首次检查之后才装好。
  useEffect(() => {
    if (adbPhase !== "found") checkedAdb.current = false;
    if (desktop && adbPhase === "found" && !checkedAdb.current && state?.phase === "done" && !state.tools.adb) {
      checkedAdb.current = true;
      loop.smaEnvCheck().catch(e => setError(String(e)));
    }
  }, [desktop, adbPhase, state?.phase]);
  const refresh = async () => {
    if (!desktop) return;
    const next = await loop.smaEnvState();
    setState(old => old && old.revision > next.revision ? old : next);
    setError("");
  };
  return { state, error, desktop, specs, refresh };
}

const phoneStatus = { checking: "正在检查", installing: "正在安装，请留意手机上的确认提示", ready: "已就绪", error: "需要处理" };
function preparing(s?: SmaEnvState) {
  return Object.values(s?.phoneSetup ?? {}).some(p => p.status === "checking" || p.status === "installing");
}
function summary(s?: SmaEnvState) {
  if (s && !s.phase) {
    if (s.stage === "disabled") return "SMA 已停用";
    if (s.stage === "approval") return "SMA 等待运行授权";
    return "SMA 未安装";
  }
  if (!s || s.phase === "checking") return "正在检查本机环境…";
  if (s.phase === "installing") return `${steps[s.stage]}…`;
  if (s.phase === "error") return `${steps[s.stage] ?? "准备运行环境"}失败`;
  if (s.phase === "cancelled") return "已取消安装";
  if (s.ready && !s.scripts.length) return "脚本校验未通过";
  const phones = Object.values(s.phoneSetup ?? {});
  const errors = phones.filter(p => p.status === "error").length;
  if (errors) return `${errors} 台手机需要处理`;
  if (preparing(s)) return "正在准备手机组件…";
  if (s.ready && phones.length) return `${phones.length} 台手机组件已就绪`;
  if (s.ready) return "运行环境已就绪";
  return "运行环境尚未就绪";
}

export function SmaEnvCard({ ctx, onManage }: { ctx: Ctx; onManage: () => void }) {
  const { desktop, state: s, error } = ctx.sma;
  if (!desktop) return null;
  const inactive = s?.stage === "disabled" || s?.stage === "approval";
  const action = <button className="btn sm" onClick={inactive ? onManage : ctx.openSma}>{inactive ? "管理插件" : s?.phase === "installing" ? "查看进度" : "查看环境"}</button>;
  const healthy = !error && s?.ready && s.scripts.length > 0 && s.phase === "done" && Object.values(s.phoneSetup ?? {}).every(p => p.status === "ready");
  const status = <span className={healthy ? "up" : "dim"}>{error || summary(s)}</span>;
  return <div className="card set-card">
    <h4 className="h4">环境检查 · SMA 流程</h4>
    <div className="sma-inline" role="status">{status}{action}</div>
    <div className="src">{s?.phase === "" ? "SMA 用于自动化流程，基础读屏仍可使用。" : "LOOP 自动准备运行环境，已添加的手机连接后会自动检查并补齐组件。"}</div>
  </div>;
}

export function SmaEnvSheet({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  const { state: s, error } = ctx.sma;
  const [waiting, setWaiting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const installing = s?.phase === "installing";
  useEffect(() => { if (!installing) setCancelling(false); }, [installing]);
  const busy = waiting || installing || s?.phase === "checking" || preparing(s);
  const tools = s?.tools ?? {};
  const run = async (action: () => Promise<void>) => {
    setWaiting(true);
    try { await action(); } catch (e) { ctx.toast(String(e), true); }
    finally { setWaiting(false); }
  };
  const row = (key: SmaTool) => {
    const tool = tools[key];
    const active = installing && (s.stage === key || (key === "sma" && s.stage === "venv"));
    return <div className="sma-row" key={key}>
      <span className={tool ? "up" : active ? "sma-active" : "dim"} aria-label={tool ? "已找到" : active ? "安装中" : "未就绪"}>{tool ? "✓" : active ? "…" : "○"}</span>
      <div><b>{labels[key]}</b> {tool && <span className="mono dim">{tool.version}</span>}
        <div className={tool ? "dim mono" : "dim"}>{active ? steps[s.stage] : tool ? tool.path : "待安装"}</div>
      </div>
    </div>;
  };
  return <Sheet title="SMA 运行环境" icon="⌁" sub="SMA 用于手机自动化。电脑任务请到「设置 → 常用设置」查看 Codex。" width={680} onClose={onClose}
    foot={<div className="sma-footer">
      {s?.phase === "" && <button className="btn pri" disabled={busy} onClick={() => run(loop.smaEnvInstall)}>安装 SMA 插件并准备环境</button>}
      {s?.phase !== "" && s?.phase !== "error" && s?.phase !== "cancelled" && <button className="btn gh" disabled={!s || busy} onClick={() => run(loop.smaEnvCheck)}>重新检查</button>}
      <span className="sp" />
      {installing && <button className="btn" disabled={cancelling || waiting} onClick={() => run(async () => { await loop.smaEnvCancel(); setCancelling(true); })}>{cancelling ? "正在取消…" : "取消安装"}</button>}
      {(s?.phase === "error" || s?.phase === "cancelled") && <button className="btn pri" disabled={busy} onClick={() => { setCancelling(false); run(loop.smaEnvInstall); }}>重试自动安装</button>}
      <button className={`btn ${s?.ready && !busy ? "pri" : "gh"}`} onClick={onClose}>{installing ? "后台继续" : "关闭"}</button>
    </div>}>
    <div className="sma-sheet">
      <div className="sma-summary" role="status">{error || summary(s)}</div>
      {installing && <div className="upd-prog"><div className="bar"><div className="ind" /></div></div>}
      {s?.error && <div className="adb-err" role="alert"><UserError error={s.error} /></div>}
      {Object.entries(s?.phoneSetup ?? {}).map(([serial, phone]) => <div className="sma-row" key={serial}>
        <span className={phone.status === "ready" ? "up" : "dim"} aria-hidden>{phone.status === "ready" ? "✓" : phone.status === "error" ? "!" : "…"}</span>
        <div><b>{phone.name || serial}</b> · {phoneStatus[phone.status]}
          {phone.error && <div className="adb-err" role="alert"><UserError error={phone.error} />。处理后点「重新检查」。</div>}
        </div>
      </div>)}
      {!!s?.phase && s.stage !== "plugin" && (s.phase !== "checking" || Object.keys(tools).length > 0) && <>
        {(["python", "node", "npm", "java", "adb"] as const).map(row)}
        <div className="sma-group">自动化组件</div>
        {!tools.sma && row("wheel")}{row("sma")}{row("appium")}{row("driver")}
        <div className="sma-group">业务脚本</div>
        <div className="sma-row">
          <span className={s.scripts.length ? "up" : "dim"}>{s.scripts.length ? "✓" : "○"}</span>
          <div><b>已加载 {s.scripts.length} 个流程{ s.bundleVersion ? ` · bundle ${s.bundleVersion}` : "" }</b>
            <div className="dim">{s.bundleSource === "bundle" ? "版本化 bundle · 已校验 SHA-256" : s.bundleSource === "legacy" ? "旧版目录 · 已校验内置脚本指纹" : "尚未记录 bundle 来源"}</div>
            <div className="dim">{s.scripts.map(id => ctx.sma.specs.find(spec => spec.id === id)?.title ?? id).join("、") || "正在校验内置脚本"}</div>
          </div>
        </div>
        <p className="dim">AI 自愈由 Loop 网关统一计费和审计；SMA 不会直接读取外部模型 Key。</p>
        <p className="dim">安装目录：<span className="mono">{s.installDir}</span></p>
      </>}
    </div>
  </Sheet>;
}
