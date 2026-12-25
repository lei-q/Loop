import { useEffect, useState } from "react";
import { loop } from "../../api";
import { getTransport, tauriTransport } from "../../transport";
import { Toggle } from "../../ui/kit";
import { LearningFeedbackSettings } from "./LearningFeedbackSettings";

export function ExperienceCard() {
  const desktop = getTransport() === tauriTransport;
  const [state, setState] = useState<Awaited<ReturnType<typeof loop.experience>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!desktop) return;
    let active = true;
    loop.experience().then(s => { if (active) setState(s); }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [desktop]);
  if (!desktop) return null;
  async function change(enabled?: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { setState(await loop.experience(enabled)); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return <section className="card set-card" aria-labelledby="experience-title">
    <h3 className="h4" id="experience-title">隐私与体验</h3>
    <div className="set-preference">
      <div>体验信息收集
        <small>默认开启。为改善 LOOP，按版本向开发团队发送任务结果、工具报错、纠正信号、耗时、估算费用和运营试验结论的汇总计数。</small>
        <small>不发送对话原文、附件、截图、账号、设备标识或密钥。关闭后停止收集和发送，并清除本机待发统计。已送达的汇总不会撤回。</small>
      </div>
      <Toggle label="体验信息收集" on={state?.enabled ?? false} disabled={!state || busy} onChange={change}/>
    </div>
    <p className="model-note" role="status">{!state ? error || "正在读取设置…" : !state.enabled ? "已关闭" :
      !state.destination ? "尚未配置接收服务，当前不收集、不发送。" :
      (state.failed ? "上次发送失败，将自动重试。" : state.lastSent ? "上次发送于 " + new Date(state.lastSent).toLocaleString() : "等待首批统计") + " · " + state.destination}</p>
    {error && <div role="alert">{state && error} <button className="btn sm" onClick={() => change()}>重新读取</button></div>}
    <LearningFeedbackSettings />
  </section>;
}
