import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { loop, type SmaEnvState, type SmaTool } from "../api";
import type { Ctx } from "../LoopApp";
import { getTransport, listen, tauriTransport } from "../transport";
import { Sheet } from "./Sheet";

const steps: Record<string, string> = {
  check: "检查本机环境", venv: "创建 Python 独立环境", sma: "安装 SMA 和 Python 依赖",
  appium: "安装 Appium", driver: "安装 UiAutomator2 驱动", verify: "验证已安装的组件",
};
const labels: Record<SmaTool, string> = {
  python: "Python", wheel: "SMA 安装包", sma: "sma_autoui", node: "Node.js", npm: "npm",
  appium: "Appium", driver: "UiAutomator2", java: "Java", adb: "adb",
};
const links = {
  python: "https://www.python.org/downloads/", node: "https://nodejs.org/zh-cn/download",
  java: "https://adoptium.net/temurin/releases/?version=17", appium: "https://appium.io/docs/en/latest/quickstart/install/",
};

/** 全局只订阅一次，关闭弹窗和切换页面都不影响安装。 */
export function useSmaEnv(adbPhase?: string) {
  const [state, setState] = useState<SmaEnvState>();
  const [error, setError] = useState("");
  const desktop = getTransport() === tauriTransport;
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
      if (active && !current.phase) await loop.smaEnvCheck();
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; sub.then(stop => stop()).catch(() => {}); };
  }, [desktop]);
  // adb 可能在 SMA 首次检查之后才装好。
  useEffect(() => {
    if (desktop && adbPhase === "found" && state?.phase === "done" && !state.tools.adb) {
      loop.smaEnvCheck().catch(e => setError(String(e)));
    }
  }, [desktop, adbPhase]);
  return { state, error, desktop };
}

function summary(s?: SmaEnvState) {
  if (!s?.phase || s.phase === "checking") return "正在检查本机环境…";
  if (s.phase === "installing") return `${steps[s.stage]}…`;
  if (s.phase === "error") return "需要处理";
  if (s.phase === "cancelled") return "已取消安装";
  if (s.ready && !s.scripts.length) return "运行环境已安装，待导入业务脚本";
  if (s.ready) return s.doctor === false ? "组件已安装，驱动诊断未通过" : "运行环境已就绪";
  const missing = (["python", "node", "java", "adb"] as const).filter(k => !s.tools[k]);
  if (missing.length) return `还需要 ${missing.map(k => labels[k]).join("、")}`;
  if (!s.tools.sma && !s.tools.wheel) return "待选择 SMA 安装包";
  return s.canInstall ? "可自动安装缺少的组件" : "需要手动配置";
}

export function SmaEnvCard({ ctx, inline }: { ctx: Ctx; inline?: boolean }) {
  const { desktop, state: s, error } = ctx.sma;
  if (!desktop) return null;
  const action = <button className="btn sm" onClick={ctx.openSma}>{s?.phase === "installing" ? "查看进度" : s?.ready ? "查看环境" : "配置环境"}</button>;
  const status = <span className={s?.ready && s.doctor !== false && s.phase === "done" ? "up" : "dim"}>{error || summary(s)}</span>;
  if (inline) return <div className="sma-inline">SMA 流程（可选）{status}{action}</div>;
  return <div className="card set-card">
    <h4 className="h4">环境检查 · SMA 流程</h4>
    <div className="sma-inline" role="status">{status}{action}</div>
    <div className="src">仅在使用 SMA 自动化脚本时需要。可以稍后再装，不影响其他手机操作。</div>
  </div>;
}

export function SmaEnvSheet({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  const { state: s, error } = ctx.sma;
  const [waiting, setWaiting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const installing = s?.phase === "installing";
  const busy = waiting || installing || s?.phase === "checking";
  const tools = s?.tools ?? {};
  const run = async (action: () => Promise<void>) => {
    setWaiting(true);
    try { await action(); } catch (e) { ctx.toast(String(e), true); }
    finally { setWaiting(false); }
  };
  const missing: Record<SmaTool, string> = {
    python: "请安装 Python 3.12 或更高的 3.x 版本。", node: "请安装 Node.js 18 或更高版本，建议选择 LTS。",
    java: "请安装 JDK 17，或设置 JAVA_HOME 后重新打开 Loop。", adb: "通过 Loop 的 adb 引导安装或选择已有工具。",
    npm: "需要 npm 8 或更高版本，可随 Node.js 一起安装。",
    wheel: "选择已验证的 sma_autoui-1.5.0-py3-none-any.whl。",
    sma: !tools.python ? "等待安装 Python" : !tools.wheel ? "等待选择安装包" : "可自动安装到独立 Python 环境",
    appium: tools.npm ? "可自动安装到 Loop 目录" : "等待 Node.js 和 npm",
    driver: tools.npm ? "可自动安装兼容驱动" : "请先配置 npm，或手动安装驱动。",
  };
  const download = (key: keyof typeof links) => <button className="btn sm gh" disabled={busy} onClick={() => run(() => openUrl(links[key]))}>官网安装</button>;
  const row = (key: SmaTool) => {
    const tool = tools[key];
    const active = installing && (s.stage === key || (key === "sma" && s.stage === "venv"));
    return <div className="sma-row" key={key}>
      <span className={tool ? "up" : active ? "sma-active" : "dim"} aria-label={tool ? "已找到" : active ? "安装中" : "未就绪"}>{tool ? "✓" : active ? "…" : "○"}</span>
      <div><b>{labels[key]}</b> {tool && <span className="mono dim">{tool.version}</span>}
        <div className={tool ? "dim mono" : "dim"}>{active ? steps[s.stage] : tool ? tool.path : missing[key]}</div>
      </div>
      <div className="sma-actions">
        {!tool && (key === "python" || key === "node" || key === "java") && download(key)}
        {!tool && key === "npm" && tools.node && download("node")}
        {!tool && key === "adb" && <button className="btn sm" disabled={busy} onClick={ctx.adb}>配置 adb</button>}
        {(key === "python" || key === "node" || key === "wheel") && <button disabled={busy} className={`btn sm ${tool ? "gh" : ""}`} onClick={() => run(() => loop.smaEnvUse(key))}>{tool ? "更换" : key === "wheel" ? "选择安装包" : "选择文件"}</button>}
      </div>
    </div>;
  };
  return <Sheet title="SMA 运行环境" icon="⌁" sub="只在这台电脑上配置，不会启动手机任务。" width={680} onClose={onClose}
    foot={<div className="sma-footer">
      <button className="btn gh" disabled={busy} onClick={() => run(loop.smaEnvCheck)}>重新检查</button>
      <span className="sp" />
      {installing && <button className="btn" disabled={cancelling || waiting} onClick={() => run(async () => { await loop.smaEnvCancel(); setCancelling(true); })}>{cancelling ? "正在取消…" : "取消安装"}</button>}
      {!installing && s?.canInstall && <button className="btn pri" disabled={busy} onClick={() => { setCancelling(false); run(loop.smaEnvInstall); }}>{s.phase === "error" ? "重试自动安装" : "自动安装可用项"}</button>}
      <button className={`btn ${s?.ready && !busy ? "pri" : "gh"}`} onClick={onClose}>{installing ? "后台继续" : "关闭"}</button>
    </div>}>
    <div className="sma-sheet">
      <div className="sma-summary" role="status">{error || summary(s)}</div>
      {installing && <div className="upd-prog"><div className="bar"><div className="ind" /></div></div>}
      {s?.error && <div className="adb-err" role="alert">{steps[s.stage]}：{s.error}。请检查网络、版本和目录权限后重试。</div>}
      {s?.doctor === false && !busy && <div className="adb-err">Appium Doctor 未通过。请检查 JDK、Android SDK 和命令行工具（如 apkanalyzer）。这不一定影响读屏，尚未测试手机连接。</div>}
      {!!s?.phase && (s.phase !== "checking" || Object.keys(tools).length > 0) && <>
        {(["python", "node", "npm", "java", "adb"] as const).map(row)}
        <div className="sma-group">自动化组件</div>
        {!tools.sma && row("wheel")}{row("sma")}{row("appium")}{row("driver")}
        <div className="sma-group">业务脚本</div>
        <div className="sma-row">
          <span className={s.scripts.length ? "up" : "dim"}>{s.scripts.length ? "✓" : "○"}</span>
          <div><b>已导入 {s.scripts.length} 个流程{ s.bundleVersion ? ` · bundle ${s.bundleVersion}` : "" }</b>
            <div className="dim">{s.bundleSource === "bundle" ? "版本化 bundle · 已校验 SHA-256" : s.bundleSource === "legacy" ? "旧版目录 · 已校验内置脚本指纹" : "尚未记录 bundle 来源"}</div>
            <div className="dim">{s.scripts.map(id => id === "douyin/douyin_comment" ? "抖音点赞并评论" : id === "douyin/douyin_nurturing" ? "抖音限时浏览" : id === "ks/ks_nurturing" ? "快手限时浏览" : id === "bilibili/bili_nurturing" ? "B站限时浏览" : id === "weibo/weibo_nurturing" ? "微博限时浏览" : "小红书限时浏览").join("、") || "选择 sma_autoui 的 script 文件夹，仅导入已验证的脚本。"}</div>
          </div>
          <div className="sma-actions"><button className="btn sm" disabled={busy} onClick={() => run(() => loop.smaEnvUse("scripts"))}>导入脚本目录</button></div>
        </div>
        <p className="dim">AI 自愈由 Loop 网关统一计费和审计；SMA 不会直接读取外部模型 Key。</p>
        <p className="dim">自动安装仅补齐已满足前提的组件，不替换系统 Python 或全局 Appium。首次安装 Python 依赖可能需要十几分钟，约占 560 MB。关闭窗口后可在这里查看进度。</p>
        <details className="model-more"><summary>手动安装与存放位置</summary>
          <div>安装目录：<span className="mono">{s.installDir}</span></div>
          <div>在官网安装 Python、Node.js 或 JDK 后，点「重新检查」。也可选择本机的 Python 或 Node.js 程序。SMA 需要单独提供指定版本的安装包。</div>
          <div>已有 Appium 时，确认同一环境中已安装兼容的 UiAutomator2 驱动。{download("appium")}</div>
        </details>
      </>}
    </div>
  </Sheet>;
}
