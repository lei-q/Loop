import { useEffect, useState } from "react";
import { loop, TraceStep } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "./Dropdown";
import { Icon } from "./icons";

const METHOD: Record<string, string> = { auto: "自动", vision: "看屏幕", ai: "Loop 写", human: "你" };
const REASONS: [string, string][] = [["wrong_place", "点错了位置"], ["misread", "理解错了内容"], ["not_like_me", "回复不像这个人"], ["should_not", "不该做这一步"]];

/** 操作轨迹 (DEV_DOC §5.4): every step, how it was done, and「这一步不对？」. */
export function Trace({ ctx, runId, onClose }: { ctx: Ctx; runId: string; onClose: () => void }) {
  const [steps, setSteps] = useState<TraceStep[]>([]);
  const [onlyOdd, setOnlyOdd] = useState(false);
  const [flagging, setFlagging] = useState<number | null>(null);
  const [reason, setReason] = useState("not_like_me");
  const [note, setNote] = useState("");
  const [shot, setShot] = useState<{ seq: number; src: string } | null>(null);
  const setPatch = async (s: TraceStep, status: "merged" | "rejected") => {
    if (!s.patch) return;
    try {
      await loop.patchSet(s.patch.id, status);
      setSteps((all) => all.map((x) => (x.seq === s.seq && x.patch ? { ...x, patch: { ...x.patch, status } } : x)));
      ctx.toast(status === "merged" ? "记下了 · 以后都这样找" : "记下了 · 不再这样找");
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  const showShot = async (s: TraceStep) => {
    if (shot?.seq === s.seq) return setShot(null);
    try {
      setShot({ seq: s.seq, src: await loop.stepShot(s.screenshot!) });
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  useEffect(() => {
    loop.trace(runId).then(setSteps).catch((e) => ctx.toast(String(e), true));
  }, [runId]);
  const shown = onlyOdd ? steps.filter((s) => s.result !== "ok" || s.method !== "auto" || s.stepPath.endsWith(".recover")) : steps;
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
        <button className="btn sm gh" onClick={onClose} aria-label="关闭"><Icon name="close" size={17}/></button>
      </div>
      {shown.map((s) => (
        <div key={s.seq}>
          <div className={`s ${s.result === "fail" || s.result === "blocked" ? "fail" : ""}`}>
            <span className="mono dim">{s.seq}</span>
            <span className="k" style={{ color: s.stepPath.endsWith(".recover") ? "var(--amber)" : s.method === "auto" ? "var(--mint)" : s.method === "vision" ? "var(--blue)" : "var(--violet)" }}>{s.stepPath.endsWith(".recover") ? "自愈" : METHOD[s.method] ?? s.method}</span>
            <div style={{ minWidth: 0 }}>
              <div>{s.intent || <span className="dim">{s.stepPath}</span>}</div>
              <div className="tr-sum">{s.summary || s.reason}</div>
              <div className="tr-ai">
                {s.usedAi
                  ? <span className="tr-tag ai" title={s.aiCalls ? `调用模型 ${s.aiCalls} 次` : "模型没有回答"}>
                      AI{s.aiModel ? ` · ${s.aiModel}` : " · 没有回答"}{s.aiMs ? ` · ${(s.aiMs / 1000).toFixed(1)}s` : ""}{s.aiCalls > 1 ? ` · ${s.aiCalls} 次` : ""}{s.costCny > 0 ? ` · ¥${s.costCny < 0.01 ? s.costCny.toFixed(4) : s.costCny.toFixed(2)}` : ""}
                    </span>
                  : <span className="tr-tag">不用 AI · 按脚本</span>}
                {s.confidence != null && <span className="tr-tag">置信度 {s.confidence.toFixed(2)}</span>}
              </div>
              {s.patch && (
                <div className="tr-patch">
                  <span className="dim">学到新找法：</span>
                  <span className="mono">{s.patch.selector}</span>
                  {s.patch.status === "pending" && <span className="dim">（下次先试这个）</span>}
                  {s.patch.status === "merged" && <span className="tr-tag">以后都这样找</span>}
                  {s.patch.status === "rejected" && <span className="tr-tag">不用了</span>}
                  {s.patch.status !== "merged" && <button className="btn sm gh" onClick={() => setPatch(s, "merged")}>以后都这样找</button>}
                  {s.patch.status !== "rejected" && <button className="btn sm gh" onClick={() => setPatch(s, "rejected")}>别这样找</button>}
                </div>
              )}
            </div>
            <div className="row2">
              <span className="mono dim2">{s.ms ? `${(s.ms / 1000).toFixed(1)}s` : ""}</span>
              {s.screenshot && <button className="btn sm gh" onClick={() => showShot(s)}>{shot?.seq === s.seq ? "收起截图" : "看截图"}</button>}
              <button className="btn sm gh" onClick={() => setFlagging(flagging === s.seq ? null : s.seq)}>这一步不对？</button>
            </div>
          </div>
          {shot?.seq === s.seq && (
            <div style={{ padding: "4px 0 12px 108px" }}>
              <img src={shot.src} alt="这一步的屏幕" style={{ maxWidth: 260, maxHeight: 520, borderRadius: 8, border: "1px solid var(--line)" }} />
            </div>
          )}
          {flagging === s.seq && (
            <div className="row2" style={{ padding: "4px 0 12px 108px", flexWrap: "wrap" }}>
              <Dropdown size="sm" value={reason} onChange={setReason} items={REASONS.map(([k, l]) => ({ value: k, label: l }))} />
              <input placeholder="说一句（可选）" value={note} onChange={(e) => setNote(e.target.value)} style={{ flex: 1 }} />
              <button className="btn sm pri" onClick={() => submit(s.seq)}>记下</button>
            </div>
          )}
        </div>
      ))}
      {steps.length === 0 && <div className="empty-state">这次没有记录到步骤</div>}
      {steps.length > 0 && (() => {
        const ai = steps.filter((s) => s.usedAi);
        const aiMs = ai.reduce((a, s) => a + s.aiMs, 0);
        const cost = steps.reduce((a, s) => a + s.costCny, 0);
        return <div className="tr-foot dim">共 {steps.length} 步 · 用了 AI 的 {ai.length} 步{aiMs ? ` · 模型耗时 ${(aiMs / 1000).toFixed(1)}s` : ""}{cost > 0 ? ` · 花费 ¥${cost.toFixed(3)}` : ""}</div>;
      })()}
    </div>
  );
}
