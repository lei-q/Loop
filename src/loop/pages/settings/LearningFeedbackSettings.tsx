import { useEffect, useState } from "react";
import { loop, type FeedbackMode, type LearningFeedback } from "../../api";

const modes: Record<FeedbackMode, string> = {
  off: "关闭", receive: "仅接收更新", aggregate: "接收更新并贡献汇总", samples: "接收更新并贡献汇总及操作样本",
};

export function LearningFeedbackSettings() {
  const [state, setState] = useState<LearningFeedback>();
  const [mode, setMode] = useState<FeedbackMode>("off");
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, reload] = useState(0);
  function show(data: LearningFeedback) {
    setState(data);
    setMode(data.mode);
    setScope(data.scope || data.partitions[0]?.scope || "");
  }
  useEffect(() => {
    let active = true;
    setError("");
    loop.learningFeedback().then(data => { if (active) show(data); }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [revision]);
  async function save() {
    if (busy || !state) return;
    setBusy(true);
    setError("");
    try { show(await loop.learningFeedback({ scope, mode, expectedSince: state.sinceMs })); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  const selected = state?.partitions.find(p => p.scope === scope);
  const changed = state && (mode !== state.mode || (mode !== "off" && scope !== state.scope));
  return <div className="learning-feedback">
    <div className="set-preference">
      <div>手机操作经验共享<small>{state ? modes[state.mode] : "读取中…"}</small></div>
      {state && <select className="input" aria-label="手机操作经验共享" value={mode}
        disabled={busy || (!state.destination && state.mode === "off")} onChange={e => setMode(e.target.value as FeedbackMode)}>
        {Object.entries(modes).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
      </select>}
    </div>
    {state && !state.destination && <p className="model-note">此版本尚未配置进化服务。</p>}
    {state && mode !== "off" && <>
      <div className="set-preference"><label htmlFor="learning-scope">手机与应用</label>
        <select className="input" id="learning-scope" value={scope} disabled={busy || !state.partitions.length} onChange={e => setScope(e.target.value)}>
          {!state.partitions.length && <option value="">请先添加手机</option>}
          {state.partitions.map(p => <option key={p.scope} value={p.scope}>{p.phone} · {p.app} · {p.scope.slice(-6)}</option>)}
        </select></div>
      <p className="model-note">{state.destination} · 使用匿名安装身份接收知识包并反馈安装和撤回状态。</p>
      {mode !== "receive" && <p className="model-note">贡献授权后的任务成败、失败类型、耗时、费用和知识使用汇总。
        {mode === "samples" && "另提供有限的去标识步骤、页面结构特征和应用版本，查询词以参数替代。"}
        个人对话、截图、控件树原文和账号保留在本地。</p>}
      {!state.idleEnabled && <p className="model-note">空闲学习已关闭，同步暂停。</p>}
      {selected && state.scope === scope && <p role="status" className="model-note">
        {selected.lastSync && selected.lastSync >= (state.sinceMs ?? 0) ?
          `最近同步 ${new Date(selected.lastSync).toLocaleString()} · ${selected.failed ? "需要重试" : "完成"} · ${selected.pending} 项待发` : "等待首次同步"}
      </p>}
    </>}
    {changed && <>
      <p className="model-note">{mode === "off" ? "关闭后停止同步并清空本机待发队列。" : "保存后仅同步所选手机和应用，从本次授权起算。"}</p>
      <div className="row"><button className="btn sm" disabled={busy} onClick={() => show(state)}>取消</button>
        <button className="btn sm primary" disabled={busy || (mode !== "off" && !selected)} onClick={save}>{busy ? "保存中…" : "确认保存"}</button></div>
    </>}
    {error && <div role="alert">{error} <button className="btn sm" disabled={busy} onClick={() => reload(n => n + 1)}>重新读取</button></div>}
  </div>;
}
