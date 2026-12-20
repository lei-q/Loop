import { useEffect, useRef, useState } from "react";
import { Footprint, loop } from "../api";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";

/**
 * A name you can click to change (手机名称 / 账号名). Enter or leaving the field saves, Esc
 * cancels. `save` throws to keep the field open with the error shown by the caller's toast.
 */
export function Rename({ value, save, className, title = "改名" }: { value: string; save: (v: string) => Promise<void>; className?: string; title?: string }) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState(value);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!edit) setV(value); }, [value, edit]);
  useEffect(() => { if (edit) ref.current?.select(); }, [edit]);
  const commit = async () => {
    const t = v.trim();
    if (!t || t === value) { setEdit(false); setV(value); return; }
    setBusy(true);
    try { await save(t); setEdit(false); } catch { ref.current?.focus(); } finally { setBusy(false); }
  };
  if (!edit) {
    return (
      <span className={`rn ${className ?? ""}`} title={title} onClick={(e) => { e.stopPropagation(); setEdit(true); }}>
        {value}<span className="rn-ic" aria-hidden><Icon name="edit" size={13}/></span>
      </span>
    );
  }
  return (
    <input ref={ref} className={`rn-in ${className ?? ""}`} value={v} maxLength={30} disabled={busy}
      onClick={(e) => e.stopPropagation()} onChange={(e) => setV(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) commit(); if (e.key === "Escape") { e.stopPropagation(); setEdit(false); setV(value); } }} />
  );
}

/**
 * 移除手机 / 账号. Removing always stops what it was doing; the checkbox decides whether its data
 * (run history and screenshots, numbers, memory, content; for a phone also its accounts) goes too.
 */
export function RemoveSheet({ kind, id, name, onDone, onClose, toast }: {
  kind: "phone" | "account"; id: string; name: string; onDone: () => void; onClose: () => void; toast: (m: string, bad?: boolean) => void;
}) {
  const [f, setF] = useState<Footprint | null>(null);
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { loop.footprint(kind, id).then(setF).catch(() => setF(null)); }, [kind, id]);
  const what = kind === "phone" ? "手机" : "账号";
  const accounts = f?.accounts ?? [];
  const parts = f ? [
    kind === "phone" && accounts.length ? `${accounts.length} 个账号（${accounts.slice(0, 4).join("、")}${accounts.length > 4 ? " 等" : ""}）` : "",
    f.runs ? `${f.runs} 次运行记录和截图` : "",
    f.snapshots ? `${f.snapshots} 次数据记录` : "",
    f.memories ? `${f.memories} 条记忆` : "",
    f.contents ? `${f.contents} 条内容` : "",
  ].filter(Boolean) : [];
  const go = async () => {
    setBusy(true);
    try {
      if (kind === "phone") await loop.removePhone(id, purge);
      else await loop.removeAccount(id, purge);
      toast(purge ? `已移除${what}「${name}」和它的数据` : `已移除${what}「${name}」· 数据保留，重新添加时会接上`);
      onDone();
      onClose();
    } catch (e) {
      toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet icon="⊖" title={`移除${what}「${name}」`} width={520} onClose={onClose}
      foot={<>
        <span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className={`btn ${purge ? "rd" : "pri"}`} disabled={busy || (purge && f?.busy)} onClick={go}>{busy ? "移除中…" : purge ? "移除并删除数据" : `移除${what}`}</button>
      </>}>
      <div className="rm">
        <p>移除后，Loop 不再{kind === "phone" ? "使用这部手机，它上面的账号也一起停下" : "替这个账号做事"}：日常任务停掉，排队的运行取消，「需要你」关闭，没发的草稿和排期作废。</p>
        <label className={`rm-opt ${purge ? "on" : ""}`}>
          <input type="checkbox" checked={purge} onChange={(e) => setPurge(e.target.checked)} />
          <div>
            <b>同时删除关联数据</b>
            <div className="dim">{parts.length ? parts.join("、") : f ? "目前没有关联数据" : "…"}{kind === "phone" ? "；连同这部手机上的账号一起删除" : ""}，删除后不能恢复。</div>
          </div>
        </label>
        {!purge && <div className="hint">不勾选：数据留着。之后{kind === "phone" ? "再添加这部手机" : "在同一部手机上用同一个账号名重新添加"}，运行记录、数据走势、记忆和人设都会接上。</div>}
        {purge && f?.busy && <div className="hint down">{what}正在执行任务，等它做完（或先接管手机）再删除数据。</div>}
      </div>
    </Sheet>
  );
}
