import { useEffect, useState } from "react";
import { loop, TraceStep } from "../api";
import type { Ctx } from "../LoopApp";

const METHOD: Record<string, string> = { auto: "自动", vision: "看屏幕", ai: "Loop 写", human: "你" };
const REASONS: [string, string][] = [["wrong_place", "点错了位置"], ["misread", "理解错了内容"], ["not_like_me", "回复不像这个人"], ["should_not", "不该做这一步"]];

/** 操作轨迹 (DEV_DOC §5.4): every step, how it was done, and「这一步不对？」. */
export function Trace({ ctx, runId, onClose }: { ctx: Ctx; runId: string; onClose: () => void }) {
  const [steps, setSteps] = useState<TraceStep[]>([]);
  const [onlyOdd, setOnlyOdd] = useState(false);
  const [flagging, setFlagging] = useState<number | null>(null);
  const [reason, setReason] = useState("not_like_me");
  const [note, setNote] = useState("");
  useEffect(() => {
    loop.trace(runId).then(setSteps).catch((e) => ctx.toast(String(e), true));
  }, [runId]);
  const shown = onlyOdd ? steps.filter((s) => s.result !== "ok" || s.method !== "auto") : steps;
  const submit = async (seq: number) => {
    try {
      const r: any = await loop.flagStep(runId, seq, reason, note);
      ctx.toast(r.patchId ? "记下了 · 这一步的点法会改" : r.trustLowered ? "记下了 · 改回每条先给我看" : "记下了 · 下次会避开");
      setFlagging(null);
      setNote("");
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  return (
    <div className="drawer trace">
      <div className="row2" style={{ marginBottom: 14 }}>
        <h2 className="h2">操作轨迹</h2>
        <span className="mono dim2">{runId}</span>
        <span style={{ flex: 1 }} />
        <div className="seg">
          <button className={!onlyOdd ? "on" : ""} onClick={() => setOnlyOdd(false)}>每一步</button>
          <button className={onlyOdd ? "on" : ""} onClick={() => setOnlyOdd(true)}>只看异常</button>
        </div>
        <button className="btn sm gh" onClick={onClose}>✕</button>
      </div>
      {shown.map((s) => (
        <div key={s.seq}>
          <div className={`s ${s.result === "fail" || s.result === "blocked" ? "fail" : ""}`}>
            <span className="mono dim">{s.seq}</span>
            <span className="k" style={{ color: s.method === "auto" ? "var(--mint)" : s.method === "vision" ? "var(--blue)" : "var(--violet)" }}>{METHOD[s.method] ?? s.method}</span>
            <div>
              <div>{s.intent || <span className="dim">{s.stepPath}</span>}</div>
              {s.reason && <div className="dim" style={{ fontSize: 12 }}>{s.reason}</div>}
            </div>
            <div className="row2">
              <span className="mono dim2">{s.ms ? `${(s.ms / 1000).toFixed(1)}s` : ""}</span>
              <button className="btn sm gh" onClick={() => setFlagging(flagging === s.seq ? null : s.seq)}>这一步不对？</button>
            </div>
          </div>
          {flagging === s.seq && (
            <div className="row2" style={{ padding: "4px 0 12px 108px", flexWrap: "wrap" }}>
              <select value={reason} onChange={(e) => setReason(e.target.value)}>
                {REASONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
              <input placeholder="说一句（可选）" value={note} onChange={(e) => setNote(e.target.value)} style={{ flex: 1 }} />
              <button className="btn sm pri" onClick={() => submit(s.seq)}>记下</button>
            </div>
          )}
        </div>
      ))}
      {steps.length === 0 && <div className="empty-state">这次没有记录到步骤</div>}
    </div>
  );
}
