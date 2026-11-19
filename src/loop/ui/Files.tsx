import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ago, loop, PhoneFile, Transfer } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";

const ICON: Record<string, string> = { image: "🖼", video: "🎬", doc: "📄" };
export const fsize = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const kindOf = (name: string) => (/\.(jpe?g|png|webp|gif|heic|bmp)$/i.test(name) ? "image" : /\.(mp4|mov|3gp|mkv|webm|m4v)$/i.test(name) ? "video" : "doc");

/**
 * Every transfer, live: the list from loop_transfers, updated by `loop://transfer` events, plus
 * the speed of each running one. One store for the whole app (title bar chip, 传文件 sheet).
 */
type Speed = { at: number; done: number; bps: number };
let items: Transfer[] = [];
const speed = new Map<string, Speed>();
const subs = new Set<() => void>();
let started = false;
const changed = () => subs.forEach((f) => f());

function upsert(t: Transfer) {
  const i = items.findIndex((x) => x.id === t.id);
  if (t.status === "running") {
    const prev = speed.get(t.id);
    const now = Date.now();
    if (prev && now > prev.at) {
      const bps = ((t.done - prev.done) * 1000) / (now - prev.at);
      speed.set(t.id, { at: now, done: t.done, bps: prev.bps ? prev.bps * 0.6 + bps * 0.4 : bps });
    } else speed.set(t.id, { at: now, done: t.done, bps: 0 });
  } else speed.delete(t.id);
  items = i >= 0 ? items.map((x) => (x.id === t.id ? t : x)) : [t, ...items];
  // Same order as loop_transfers: what is going first, then newest first.
  items.sort((a, b) => Number(active(b)) - Number(active(a)) || b.createdAt - a.createdAt);
  changed();
}

function start() {
  if (started) return;
  started = true;
  loop.transfers(200).then((l) => { items = l; changed(); }).catch(() => {});
  listen<Transfer>("loop://transfer", (e) => upsert(e.payload)).catch(() => {});
}

export function useTransfers(): Transfer[] {
  start();
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => items);
}
export const active = (t: Transfer) => t.status === "queued" || t.status === "running";
export const bps = (id: string) => speed.get(id)?.bps ?? 0;
export function addTransfers(ts: Transfer[]) {
  ts.forEach(upsert);
}
export async function clearTransfers() {
  await loop.transferClear();
  items = items.filter(active);
  changed();
}

/** Send local files to the phone (into 下载/Loop; photos also show in the gallery). */
export async function sendToPhone(ctx: Ctx, phoneId: string, files: string[]) {
  if (!files.length) return;
  try {
    const ts = await loop.transferSend(phoneId, files);
    addTransfers(ts);
    ctx.toast(`开始传到手机 · ${ts.length} 个文件 · 进度在标题栏「⇅」里`);
  } catch (e) {
    ctx.toast(String(e), true);
  }
}

/** Progress of a set of transfers as one number (bytes). */
function totals(ts: Transfer[]) {
  const size = ts.reduce((a, t) => a + t.size, 0);
  const done = ts.reduce((a, t) => a + (t.status === "done" ? t.size : t.done), 0);
  return { size, done, pct: size ? Math.min(100, Math.round((done / size) * 100)) : 0 };
}

/** Title bar chip while anything is transferring: overall percent; click opens 传文件. */
export function TransferChip({ ctx }: { ctx: Ctx }) {
  const all = useTransfers();
  const going = all.filter(active);
  if (!going.length) return null;
  const { pct } = totals(going);
  return (
    <button className="tbb" title="正在互传的文件" onClick={() => ctx.files(going[0].phoneId)}>
      ⇅ {going.length} 个文件 {pct}%<span className="tb-prog"><i style={{ width: `${pct}%` }} /></span>
    </button>
  );
}

function Row({ t, onReveal }: { t: Transfer; onReveal: (t: Transfer) => void }) {
  const pct = t.size ? Math.min(100, Math.round(((t.status === "done" ? t.size : t.done) / t.size) * 100)) : t.status === "done" ? 100 : 0;
  const rate = bps(t.id);
  const left = rate > 0 ? Math.max(0, (t.size - t.done) / rate) : null;
  const dir = t.direction === "up" ? `→ ${t.phoneName || "手机"}` : `← ${t.phoneName || "手机"}`;
  return (
    <div className={`xf ${t.status}`}>
      <span className="xf-ic">{ICON[kindOf(t.name)]}</span>
      <div className="xf-main">
        <div className="xf-top">
          <span className="xf-nm" title={t.direction === "up" ? t.remotePath : t.localPath}>{t.name}</span>
          <span className="dim xf-dir">{dir}</span>
        </div>
        {active(t) ? (
          <>
            <div className="xf-bar"><i className={t.status === "queued" ? "wait" : ""} style={{ width: `${t.status === "queued" ? 0 : pct}%` }} /></div>
            <div className="xf-meta dim">
              {t.status === "queued" ? "排队中" : `${fsize(t.done)} / ${fsize(t.size)} · ${pct}%`}
              {t.status === "running" && rate > 0 && ` · ${fsize(rate)}/s${left != null && left > 1 ? ` · 还要 ${left > 90 ? `${Math.round(left / 60)} 分钟` : `${Math.round(left)} 秒`}` : ""}`}
            </div>
          </>
        ) : (
          <div className="xf-meta dim">
            {t.status === "done" ? <span className="up">✓ 完成</span> : t.status === "cancelled" ? "已取消" : <span className="down">✕ 失败：{t.error || "未知原因"}</span>}
            {" · "}{fsize(t.size)} · {ago(t.endedAt ?? t.createdAt)}
          </div>
        )}
      </div>
      {active(t)
        ? <button className="btn sm gh" title="取消这个文件" onClick={() => loop.transferCancel(t.id)}>取消</button>
        : t.status === "done" && t.direction === "down" ? <button className="btn sm gh" onClick={() => onReveal(t)}>在访达中显示</button> : <span />}
    </div>
  );
}

/**
 * 传文件 (computer ↔ phone): pick or drop files to send; the phone's recent photos, screenshots
 * and downloads to copy over; what is going (progress, speed, cancel) and the 互传记录.
 */
export function FilesSheet({ ctx, phoneId, onClose }: { ctx: Ctx; phoneId: string; onClose: () => void }) {
  const p = ctx.phones.find((x) => x.id === phoneId);
  const [tab, setTab] = useState<"send" | "pull" | "log">("send");
  const [list, setList] = useState<PhoneFile[] | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [drop, setDrop] = useState(false);
  const all = useTransfers();
  const going = all.filter(active);
  const done = all.filter((t) => !active(t));
  const load = () => p && loop.phoneFiles(p.serial).then(setList).catch((e) => { setList([]); ctx.toast(String(e), true); });
  useEffect(() => { if (tab === "pull" && list === null) load(); }, [tab, phoneId]);
  // Files dropped anywhere on the window while this sheet is open go to the phone.
  const pRef = useRef(p);
  pRef.current = p;
  useEffect(() => {
    if (!p) return;
    let un: Promise<() => void>;
    try {
      un = getCurrentWebview().onDragDropEvent((ev) => {
        const t = ev.payload.type;
        setDrop(t === "over" || t === "enter");
        if (t === "drop" && ev.payload.paths.length && pRef.current) sendToPhone(ctx, pRef.current.id, ev.payload.paths);
      });
    } catch {
      return; // not inside the app window (dev preview): no file drop
    }
    return () => { un.then((f) => f()).catch(() => {}); };
  }, [p?.id]);
  const byPath = useMemo(() => new Map((list ?? []).map((f) => [f.path, f])), [list]);
  if (!p) return null;
  const pick = async () => {
    const r = await open({ multiple: true });
    if (r) sendToPhone(ctx, p.id, Array.isArray(r) ? r : [r]);
  };
  const pull = async (paths: string[]) => {
    try {
      const ts = await loop.transferPull(p.id, paths.map((x) => ({ path: x, size: byPath.get(x)?.size ?? 0 })));
      addTransfers(ts);
      setSel([]);
      ctx.toast(`开始复制到电脑 · ${ts.length} 个文件 · 放在「下载/Loop」`);
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  const reveal = (t: Transfer) => revealItemInDir(t.localPath).catch((e) => ctx.toast(String(e), true));
  const g = totals(going);
  return (
    <Sheet icon="⇅" title={`和 ${p.name} 互传文件`} sub="图片、视频、文档都可以 · 文字用 ⌘C / ⌘V" width={760} onClose={onClose}
      foot={<>
        <span className="nt">传到手机的在手机「下载/Loop」；传到电脑的在「下载/Loop」</span><span className="sp" />
        {tab === "pull" && sel.length > 0 && <button className="btn pri" onClick={() => pull(sel)}>复制 {sel.length} 个到电脑</button>}
        <button className="btn gh" onClick={onClose}>关闭</button>
      </>}
    >
      <div className="seg" style={{ marginBottom: 14 }}>
        <button className={tab === "send" ? "on" : ""} onClick={() => setTab("send")}>电脑 → 手机</button>
        <button className={tab === "pull" ? "on" : ""} onClick={() => setTab("pull")}>手机 → 电脑</button>
        <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>互传记录{done.length ? ` · ${done.length}` : ""}</button>
      </div>

      {going.length > 0 && (
        <div className="step">
          <div className="lab">正在传 · {going.length} 个文件 · {fsize(g.done)} / {fsize(g.size)}<span style={{ flex: 1 }} />
            <button className="btn sm gh" onClick={() => [...new Set(going.map((t) => t.batch))].forEach((b) => loop.transferCancel(b))}>全部取消</button>
          </div>
          <div className="xfl">{going.map((t) => <Row key={t.id} t={t} onReveal={reveal} />)}</div>
        </div>
      )}

      {tab === "send" && (
        <div className="step">
          <div className={`addp ${drop ? "drop" : ""}`} style={{ marginTop: 0, padding: 22 }} onClick={pick}>把文件拖到这里，或点击选择<small>也可以在接管时直接拖到手机画面上 · 同名文件不会被覆盖</small></div>
        </div>
      )}

      {tab === "pull" && (
        <div className="step">
          <div className="lab">最近 30 天的照片、截图和下载<span style={{ flex: 1 }} /><button className="btn sm gh" onClick={() => { setList(null); load(); }}>刷新</button></div>
          <div className="flist">
            {list === null && <div className="dim">读取中…</div>}
            {list?.length === 0 && <div className="dim">手机上最近没有新文件</div>}
            {list?.map((f) => {
              const on = sel.includes(f.path);
              return (
                <div key={f.path} className={`fi ${on ? "on" : ""}`} onClick={() => setSel(on ? sel.filter((x) => x !== f.path) : [...sel, f.path])}>
                  <span className="ck">{on ? "✓" : ""}</span>
                  <span>{ICON[f.kind]}</span>
                  <span className="nm">{f.name}<small>{f.path.replace("/sdcard/", "").replace(/\/[^/]+$/, "")}</small></span>
                  <span className="dim mono" style={{ fontSize: 11 }}>{fsize(f.size)}</span>
                  <span className="dim" style={{ fontSize: 11 }}>{ago(f.modified * 1000)}</span>
                  <button className="btn sm gh" onClick={(e) => { e.stopPropagation(); pull([f.path]); }}>复制到电脑</button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === "log" && (
        <div className="step">
          <div className="lab">互传记录<small>所有手机 · 最近 200 条</small><span style={{ flex: 1 }} />
            {done.length > 0 && <button className="btn sm gh danger" onClick={() => clearTransfers().then(() => ctx.toast("互传记录已清空")).catch((e) => ctx.toast(String(e), true))}>清空记录</button>}
          </div>
          <div className="xfl">
            {done.map((t) => <Row key={t.id} t={t} onReveal={reveal} />)}
            {done.length === 0 && <div className="dim" style={{ padding: "8px 2px" }}>还没有互传记录</div>}
          </div>
        </div>
      )}
    </Sheet>
  );
}
