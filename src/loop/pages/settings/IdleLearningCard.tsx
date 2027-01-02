import { useEffect, useRef, useState } from "react";
import { loop, type ExplorationRequest, type IdleLearningConfig, type IdleLearningView } from "../../api";
import type { Ctx } from "../../LoopApp";
import { UserError } from "../../ui/developerMode";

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
  const [scope, setScope] = useState("");
  const [grant, setGrant] = useState<ExplorationRequest | null>(null);
  const polling = useRef(0);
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
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => { void load(); }, []);

  const exploration = view?.exploration;
  const pending = exploration?.pending;
  const selected = exploration?.choices.find(c => c.scope === (pending?.scope || scope || exploration.choices[0]?.scope));
  useEffect(() => {
    if (!pending || busy) return;
    const ticket = ++polling.current;
    const timer = window.setTimeout(async () => {
      try {
        const next = await loop.idleLearning();
        if (polling.current === ticket) setView(next);
      } catch (e) {
        if (polling.current === ticket) setError(String(e));
      }
    }, 3000);
    return () => { polling.current++; window.clearTimeout(timer); };
  }, [pending, busy, view]);

  async function explore(request?: ExplorationRequest) {
    if (busy) return;
    polling.current++;
    setBusy(true);
    setError("");
    try {
      const next = await (request ? loop.idleExplore(request) : loop.idleLearning());
      setView(next);
      setGrant(null);
      if (!next.exploration.choices.some(c => c.scope === scope)) setScope("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function save(config: IdleLearningConfig, done?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await loop.setIdleLearning(config);
      if (view?.config.enabled === config.enabled) show(next);
      else setView(next);
      setGrant(null);
      if (done) toast(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function toggle(enabled: boolean) {
    if (!view || view.config.enabled === enabled) return;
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
        接管手机或前台任务开始时自动让出。
      </p>
      {!view && !error && <div className="dim">读取中…</div>}
      {view && enabled && (
        <>
          {exploration && <>
            <div className="set-preference">
              <label htmlFor="explore-scope">空闲时探索搜索入口</label>
              {exploration.choices.length > 0 && <select className="input" id="explore-scope" value={selected?.scope ?? ""}
                disabled={busy || !!grant || !!pending} onChange={e => setScope(e.target.value)}>
                {!selected && <option value="">原手机或账号已变化</option>}
                {exploration.choices.map(c => <option key={c.scope} value={c.scope}>{c.label}</option>)}
              </select>}
            </div>
            {pending ? <div className="row2">
              <span role="status">{pending.running ? "正在核对入口…" : "等待手机空闲" + (pending.expires ? "，" + clock(pending.expires) + " 前有效" : "")}</span>
              <button className="btn sm" disabled={busy} onClick={() => void explore({ action: "cancel", id: pending.id })}>
                {pending.running ? "停止探索" : "取消探索"}</button>
            </div> : grant && selected ? <>
              <p className="model-note">请将{selected.label}停在首页。15 分钟内最多尝试一次，点击「搜索」后停在空白搜索框。页面结构仅在本机保存，复验通过后可复用。</p>
              <div className="row2">
                <button className="btn sm" disabled={busy} onClick={() => { setGrant(null); setError(""); }}>取消</button>
                <button className="btn sm pri" disabled={busy} onClick={() => void explore(grant)}>{busy ? "正在安排…" : "允许探索一次"}</button>
              </div>
            </> : selected ? <div className="row2">
              <button className="btn sm" disabled={busy || view.remainingToday === 0}
                onClick={() => setGrant({action:"queue",scope:selected.scope,request:crypto.randomUUID()})}>安排一次探索</button>
              <span className="model-note">本机只读检查，最多 30 秒，计入每日预算。</span>
            </div> : <p className="model-note">在手机上用 Loop 执行一次小红书任务后可选。</p>}
          </>}
          <div className="idle-fields">
            {field("maxPerWindow", "每个空闲窗口最多跑（条）")}
            {field("dailyLimit", "每天最多跑（条，0 = 不限）")}
            {field("dailyCostCny", "每天花费上限（元，0 = 不限）")}
            {field("dailyMinutes", "每天最多用（分钟，0 = 不限）")}
            {field("staleDays", "多少天没成功算过期（留空 = 7 天）")}
          </div>
          <div className="row2" style={{ marginTop: 8 }}>
            <button className="btn sm pri" disabled={busy} onClick={saveBudget}>保存预算</button>
            <span className="dim" style={{ fontSize: 12 }}>
              今天已检查 {view.usage.count} 条 · ¥{view.usage.costCny.toFixed(2)} · {view.usage.minutes.toFixed(1)} 分钟
              {view.remainingToday == null ? "（没设上限）" : `，今天还能跑 ${view.remainingToday} 条`}
            </span>
          </div>
        </>
      )}
      {view && (
        <div style={{ marginTop: 10 }}>
          <div className="row2"><strong>今天的流程检查</strong>
            <button className="plain" disabled={busy} onClick={() => void explore()}>刷新记录</button>
          </div>
          {view.learned.length === 0 ? (
            <div className="dim" style={{ fontSize: 12 }}>
              {enabled ? "今天还没有检查记录。" : "空闲检查手机流程已关闭，不会自动复验。"}
            </div>
          ) : (
            <ul className="idle-learned">
              {view.learned.map((r) => (
                <li key={r.id}>
                  <span className="mono">{clock(r.at)}</span>
                  <span className={r.outcome === "success" ? "up" : ["expired", "cancelled"].includes(r.outcome) ? "dim" : "down"}>{r.change}</span>
                  <span className="idle-task">{r.taskText}</span>
                  <span className="dim mono">{r.reasons.includes("exploration") ? exploration?.choices.find(c => r.playbookId.startsWith("explore:" + c.scope + ":"))?.label ?? "小红书" : r.app}{r.costCny > 0 ? ` · ¥${r.costCny.toFixed(2)}` : ""}{r.durationMs > 0 ? ` · ${(r.durationMs / 1000).toFixed(0)}s` : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && <p className="down" role="alert"><UserError error={error} /></p>}
    </section>
  );
}
