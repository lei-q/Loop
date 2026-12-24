import { useEffect, useState } from "react";
import { loop, type IdleLearningConfig, type IdleLearningView } from "../../api";
import type { Ctx } from "../../LoopApp";

function clock(at: number) {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function num(v: string): number {
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : 0;
}

/** 设置 → 模型 → 空闲检查手机流程：开关、每日预算与「今天的流程检查」。 */
export function IdleLearningCard({ toast }: { toast: Ctx["toast"] }) {
  const [view, setView] = useState<IdleLearningView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ maxPerWindow: "3", dailyLimit: "0", dailyCostCny: "0", dailyMinutes: "0", staleDays: "" });

  function show(v: IdleLearningView) {
    setView(v);
    setDraft({
      maxPerWindow: String(v.config.maxPerWindow),
      dailyLimit: String(v.config.dailyLimit),
      dailyCostCny: String(v.config.dailyCostCny),
      dailyMinutes: String(v.config.dailyMinutes),
      staleDays: v.config.staleDays == null ? "" : String(v.config.staleDays),
    });
  }

  async function load() {
    try {
      show(await loop.idleLearning());
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => { void load(); }, []);

  async function save(config: IdleLearningConfig, done?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      show(await loop.setIdleLearning(config));
      if (done) toast(done);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function toggle(enabled: boolean) {
    if (!view) return;
    void save({ ...view.config, enabled }, enabled
      ? "空闲检查手机流程已开：手机空闲时会自动只读复验旧流程"
      : "空闲检查手机流程已关：不再在空闲时自动复验");
  }

  function saveBudget() {
    if (!view) return;
    const stale = draft.staleDays.trim();
    const config: IdleLearningConfig = {
      enabled: view.config.enabled,
      maxPerWindow: num(draft.maxPerWindow),
      dailyLimit: num(draft.dailyLimit),
      dailyCostCny: num(draft.dailyCostCny),
      dailyMinutes: num(draft.dailyMinutes),
      staleDays: stale === "" ? null : num(stale),
    };
    void save(config, "空闲检查手机流程预算已保存");
  }

  const enabled = view?.config.enabled ?? false;
  const field = (key: keyof typeof draft, label: string) => (
    <label className="idle-f">
      <span className="dim">{label}</span>
      <input value={draft[key]} disabled={busy} inputMode="decimal"
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
    </label>
  );

  return (
    <section className="set-card" aria-labelledby="idle-learning-title">
      <div className="row2">
        <h4 className="h4" id="idle-learning-title" style={{ margin: 0, flex: 1 }}>空闲检查手机流程</h4>
        {view && (
          <span className="seg seg-sm" role="group" aria-label="空闲检查手机流程开关">
            {([[true, "开"], [false, "关"]] as const).map(([on, l]) => (
              <button key={l} className={enabled === on ? "on" : ""} disabled={busy}
                aria-pressed={enabled === on} onClick={() => toggle(on)}>{l}</button>
            ))}
          </span>
        )}
      </div>
      <p className="dim" style={{ fontSize: 12, margin: "6px 0" }}>
        手机闲着时，Loop 会用「手机操作」的模型只读重走一遍过期或近期失败过的流程，确认它还管不管用，结果记在下面。
        你回来用手机时立刻让出；不占定时任务和对话。
      </p>
      {!view && !error && <div className="dim">读取中…</div>}
      {view && enabled && (
        <>
          <div className="idle-fields">
            {field("maxPerWindow", "每个空闲窗口最多跑（条）")}
            {field("dailyLimit", "每天最多跑（条，0 = 不限）")}
            {field("dailyCostCny", "每天花费上限（元，0 = 不限）")}
            {field("dailyMinutes", "每天占用手机上限（分钟，0 = 不限）")}
            {field("staleDays", "多少天没成功算过期（留空 = 7 天）")}
          </div>
          <div className="row2" style={{ marginTop: 8 }}>
            <button className="btn sm pri" disabled={busy} onClick={saveBudget}>保存预算</button>
            <span className="dim" style={{ fontSize: 12 }}>
              今天已复验 {view.usage.count} 条 · ¥{view.usage.costCny.toFixed(2)} · {view.usage.minutes.toFixed(1)} 分钟
              {view.remainingToday == null ? "（没设上限）" : `，今天还能跑 ${view.remainingToday} 条`}
            </span>
          </div>
        </>
      )}
      {view && (
        <div style={{ marginTop: 10 }}>
          <div className="dim" style={{ fontSize: 12, marginBottom: 4 }}>今天的流程检查</div>
          {view.learned.length === 0 ? (
            <div className="dim" style={{ fontSize: 12 }}>
              {enabled ? "今天还没有自动复验记录。手机空闲一会儿后会自动跑。" : "空闲检查手机流程已关闭，不会自动复验。"}
            </div>
          ) : (
            <ul className="idle-learned">
              {view.learned.map((r) => (
                <li key={r.id}>
                  <span className="mono">{clock(r.at)}</span>
                  <span className={r.outcome === "success" ? "up" : "down"}>{r.change}</span>
                  <span className="idle-task">{r.taskText}</span>
                  <span className="dim mono">{r.app}{r.costCny > 0 ? ` · ¥${r.costCny.toFixed(2)}` : ""}{r.durationMs > 0 ? ` · ${(r.durationMs / 1000).toFixed(0)}s` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && <p className="down" role="alert">{error}</p>}
    </section>
  );
}
