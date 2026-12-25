import { useEffect, useState, useSyncExternalStore } from "react";
import { control, ControlMsg, KEY } from "../../lib/api";
import { loop, TeachEvent, TeachState } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";

/**
 * 示范给它看 (UI_SPEC §5.12 示范): the user does a task once on a phone, Loop writes it down as a
 * skill. Recording listens to what the user already sends the phone (taps on the mirrored
 * screen, the navigation bar, typing) — `control.taps` — and reports each gesture to the
 * recorder in the app, which matches it against the screen the user saw (teach_cmds.rs).
 */
const EMPTY: TeachState = { phoneId: null, serial: null, startPackage: null, steps: [], ready: false };
let state: TeachState = EMPTY;
const subs = new Set<() => void>();
const set = (s: TeachState) => { state = s; subs.forEach((f) => f()); };

export function useTeach(): TeachState {
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
}

// Gestures go to the recorder one after another, in the order they were made.
let chain: Promise<unknown> = Promise.resolve();
let onError: ((e: string) => void) | null = null;
function report(ev: TeachEvent) {
  chain = chain.then(() => loop.teachEvent(ev).then(set).catch((e) => onError?.(String(e))));
}

const KEYS: Record<number, "home" | "back" | "enter" | "backspace" | "recents"> = {
  [KEY.HOME]: "home", [KEY.BACK]: "back", [KEY.ENTER]: "enter", [KEY.DEL]: "backspace", [KEY.APP_SWITCH]: "recents",
};
const TAP_MOVE = 0.03; // farther than this (of the screen) = a swipe
const LONG_MS = 500;
let down: { x: number; y: number; t: number } | null = null;
let wheel: { dy: number; timer: ReturnType<typeof setTimeout> } | null = null;

function listen(targets: string[], m: ControlMsg) {
  if (!state.serial || !targets.includes(state.serial)) return;
  switch (m.t) {
    case "touch":
      if (m.a === 0) down = { x: m.x, y: m.y, t: Date.now() };
      else if (m.a === 1 && down) {
        const d = Math.hypot(m.x - down.x, m.y - down.y);
        if (d < TAP_MOVE) report({ t: "tap", x: down.x, y: down.y, long: Date.now() - down.t > LONG_MS });
        else report({ t: "swipe", x1: down.x, y1: down.y, x2: m.x, y2: m.y });
        down = null;
      }
      return;
    case "scroll": {
      // A burst of wheel turns = one swipe (wheel down shows more, like a finger moving up).
      if (wheel) clearTimeout(wheel.timer);
      const dy = (wheel?.dy ?? 0) + m.dy;
      wheel = { dy, timer: setTimeout(() => {
        const r = Math.min(0.8, Math.max(0.2, Math.abs(dy) * 0.1));
        report(dy < 0 ? { t: "swipe", x1: 0.5, y1: 0.5 + r / 2, x2: 0.5, y2: 0.5 - r / 2 } : { t: "swipe", x1: 0.5, y1: 0.5 - r / 2, x2: 0.5, y2: 0.5 + r / 2 });
        wheel = null;
      }, 350) };
      return;
    }
    case "back": report({ t: "key", key: "back" }); return;
    case "text": report({ t: "text", text: m.text }); return;
    case "key": {
      const k = KEYS[m.code];
      if (k && m.a !== 1) report({ t: "key", key: k });
    }
  }
}

export async function startTeach(ctx: Ctx, phoneId: string, expectedApp?: string, accountId?: string) {
  try {
    onError = (e) => ctx.toast(e, true);
    set(await loop.teachStart(phoneId, expectedApp, accountId));
    control.taps.add(listen);
    ctx.refresh();
    ctx.pip(phoneId);
    ctx.toast("开始示范：在手机画面上正常操作一遍，Loop 记下每一步");
    return true;
  } catch (e) {
    ctx.toast(String(e), true);
    return false;
  }
}

function stop() {
  control.taps.delete(listen);
  down = null;
  set(EMPTY);
}

export function TeachSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const { phoneId } = useTeach();
  const phones = ctx.phones.filter(phone => !phone.cloud);
  return <Sheet icon="●" title="示范给它看" width={500} onClose={close} sub="选择一部本地手机，开始记录你在投屏中的操作">
    {phoneId ? <button className="btn" onClick={() => { close(); ctx.pip(phoneId); }}>继续当前示范</button> : <>
      {phones.map(phone => <button key={phone.id} className="plain day-event" onClick={() => {
        close();
        void startTeach(ctx, phone.id);
      }}>
        <Icon name="phone"/><span>{phone.name}<small>{phone.model}</small></span><b>开始示范</b>
      </button>)}
      {!phones.length && <button className="btn" onClick={ctx.addPhone}>连接本地手机</button>}
    </>}
  </Sheet>;
}

/** The 示范 panel: what has been recorded, undo, finish → review the skill and save it. */
export function TeachPanel({ ctx }: { ctx: Ctx }) {
  const t = useTeach();
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setError(""); setReview(false); }, [t.phoneId, t.steps.length]);
  async function saveSearch() {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await chain;
      await loop.teachSearch();
      stop();
      ctx.refresh();
      ctx.toast("搜索入口已存为本机候选。回到起始页并交还手机后，可在应用知识中复验。");
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  }
  // After a reload the recorder may still be running in the app: pick it up again.
  useEffect(() => {
    loop.teachState().then((s) => { if (s.phoneId && !state.phoneId) { set(s); control.taps.add(listen); onError = (e) => ctx.toast(e, true); } }).catch(() => {});
  }, []);
  if (!t.phoneId) return null;
  const p = ctx.phones.find((x) => x.id === t.phoneId);
  const unsure = t.steps.filter((s) => !s.sure).length;
  return (
    <>
      <div className="teach-p">
        <div className="teach-h">
          <span className="rec" />
          <b>示范中</b>
          <span className="dim">· {p?.name ?? "手机"}</span>
          <span className="sp" />
          <span className={`teach-rd ${t.ready ? "ok" : ""}`} title={t.ready ? "已读到当前屏幕，下一步会认得准" : "正在读屏幕：操作稍慢一点，认得更准"}>{t.ready ? "看清了" : "读屏中…"}</span>
        </div>
        <p className="teach-tip">在手机画面上正常做一遍：点、长按、滑动、打字、返回都会记下。每做一步，等一下右上角变成「看清了」再做下一步。</p>
        <ol className="teach-steps">
          {t.steps.length === 0 && <li className="empty">还没有记下步骤</li>}
          {t.steps.map((s, i) => (
            <li key={i} className={s.kind === "note" ? "note" : ""}>
              <span className="n">{i + 1}</span>
              <span className="l" title={s.intent}>{s.label}</span>
              {!s.sure && s.kind !== "note" && <span className="st wn" title="没认出稳定的文字标签，或点得太快：运行时这一步可能要靠视觉模型去找">不确定</span>}
            </li>
          ))}
        </ol>
        {unsure > 0 && <div className="teach-warn">{unsure} 步不确定：运行时会按描述用视觉模型找，花一点钱，也可能找错。可以撤销后放慢重做。</div>}
        {t.searchCandidate && <div className="teach-tip">
          已到空白搜索页？保存后，在所选学习范围内复验通过即可复用。
          <button className="btn sm" disabled={saving} onClick={saveSearch}>{saving ? "核对中…" : "确认并保存搜索入口"}</button>
          {error && <div role="alert">{error}</div>}
        </div>}
        <div className="teach-f">
          <button className="btn sm gh" disabled={saving || !t.steps.length} onClick={() => loop.teachUndo().then(set).catch((e) => ctx.toast(String(e), true))}>撤销一步</button>
          <button className="btn sm gh" disabled={saving} onClick={async () => { await loop.teachCancel().catch(() => {}); stop(); ctx.toast("示范已放弃 · 手机还在你手里，用完交还给 Loop"); }}>放弃</button>
          <span className="sp" />
          <button className="btn sm rd" disabled={saving || !t.steps.length} onClick={() => setReview(true)}>完成示范</button>
        </div>
      </div>
      {review && <TeachReview ctx={ctx} onBack={() => setReview(false)} onSaved={(id) => { setReview(false); stop(); ctx.newTask(id); }} />}
    </>
  );
}

/** Name it, look at (or edit) the skill, save. */
function TeachReview({ ctx, onBack, onSaved }: { ctx: Ctx; onBack: () => void; onSaved: (id: string) => void }) {
  const [title, setTitle] = useState("");
  const [yaml, setYaml] = useState("");
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (edited) return;
    const h = setTimeout(() => loop.teachFinish(title).then(setYaml).catch((e) => ctx.toast(String(e), true)), title ? 250 : 0);
    return () => clearTimeout(h);
  }, [title]);
  const save = async () => {
    setBusy(true);
    try {
      const id = await loop.teachSave(yaml);
      ctx.toast(`学会了「${title.trim() || "我示范的流程"}」· 交给一个号，它就能照着做`);
      ctx.refresh();
      onSaved(id);
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet icon={<span style={{ color: "var(--red)" }}>●</span>} title="把示范存成流程" sub="Loop 把你做的每一步写成了下面的脚本；需要的话可以直接改" width={680} onClose={onBack}
      foot={<>
        <span className="nt">存在你自己的目录里，应用更新不会覆盖</span><span className="sp" />
        <button className="btn gh" onClick={onBack}>回去继续示范</button>
        <button className="btn pri" disabled={busy || !yaml} onClick={save}>{busy ? "…" : "保存为流程"}</button>
      </>}>
      <div className="step">
        <div className="lab">叫什么<small>以后可以在对话里用这个名字调用</small></div>
        <input className="tin" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：擦亮闲鱼宝贝、关注第一个推荐的人" />
      </div>
      <div className="step">
        <div className="lab">脚本<small>{edited ? "你改过了：名字不会再自动写进去" : "每一步的 intent 给视觉兜底用：界面变了，Loop 按这句话找"}</small></div>
        <textarea className="teach-yaml" spellCheck={false} value={yaml} onChange={(e) => { setYaml(e.target.value); setEdited(true); }} />
      </div>
    </Sheet>
  );
}
