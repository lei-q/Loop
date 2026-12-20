import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { listen } from "../transport";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ago, loop, PhoneEntry, PhoneFile, Transfer } from "../api";
import type { Ctx, FilesOptions } from "../LoopApp";
import { Sheet } from "./Sheet";
import { MOD } from "./Clip";
import { Icon } from "./icons";

const ICON: Record<string, "image" | "folder" | "file"> = { image: "image", video: "image", doc: "file", folder: "folder" };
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
  loop.transfers(1000).then((l) => { items = l; changed(); }).catch(() => {});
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
/** Clear one phone's finished records (the others' stay). */
export async function clearTransfers(phoneId: string) {
  await loop.transferClear(phoneId);
  items = items.filter((t) => active(t) || t.phoneId !== phoneId);
  changed();
}

/** Send local files to the phone (into 下载/Loop; photos also show in the gallery). */
export async function sendToPhone(ctx: Ctx, phoneId: string, files: string[]) {
  if (!files.length) return;
  try {
    const ts = await loop.transferSend(phoneId, files);
    addTransfers(ts);
    ctx.toast(`开始传到手机 · ${ts.length} 个文件 · 进度在标题栏的传输状态里`);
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
      <Icon name="upload" size={15} />{going.length} 个文件 {pct}%<span className="tb-prog"><i style={{ width: `${pct}%` }} /></span>
    </button>
  );
}

function Row({ t, onReveal }: { t: Transfer; onReveal: (t: Transfer) => void }) {
  const pct = t.size ? Math.min(100, Math.round(((t.status === "done" ? t.size : t.done) / t.size) * 100)) : t.status === "done" ? 100 : 0;
  const rate = bps(t.id);
  const left = rate > 0 ? Math.max(0, (t.size - t.done) / rate) : null;
  const dir = t.direction === "up" ? `发送到 ${t.phoneName || "手机"}` : `来自 ${t.phoneName || "手机"}`;
  return (
    <div className={`xf ${t.status}`}>
      <span className="xf-ic"><Icon name={ICON[t.folder ? "folder" : kindOf(t.name)]} size={19} /></span>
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
            {t.status === "done" ? <span className="up"><Icon name="check" size={14}/> 完成</span> : t.status === "cancelled" ? "已取消" : <span className="down"><Icon name="close" size={14}/> 失败：{t.error || "未知原因"}</span>}
            {" · "}{t.folder ? `文件夹 · ${t.files} 个文件 · ` : ""}{fsize(t.size)} · {ago(t.endedAt ?? t.createdAt)}
          </div>
        )}
      </div>
      {active(t)
        ? <button className="btn sm gh" title="取消这个文件" onClick={() => loop.transferCancel(t.id)}>取消</button>
        : t.status === "done" && t.direction === "down" ? <button className="btn sm gh" onClick={() => onReveal(t)}>在访达中显示</button> : <span />}
    </div>
  );
}

/** Shortcuts at the top of the phone browser. */
const PLACES: [string, string][] = [["最近", "recent"], ["相机", "/sdcard/DCIM/Camera"], ["截图", "/sdcard/Pictures/Screenshots"], ["下载", "/sdcard/Download"], ["全部文件", "/sdcard"]];
const crumbs = (path: string) => {
  const parts = path.replace(/^\/sdcard\/?/, "").split("/").filter(Boolean);
  return [["存储", "/sdcard"], ...parts.map((p, i) => [p, `/sdcard/${parts.slice(0, i + 1).join("/")}`])] as [string, string][];
};

/** 手机 → 电脑: browse the phone's folders (or its recent files), pick files and folders. */
function PhoneBrowser({ ctx, phoneId, sel, setSel, gallery = false }: { ctx: Ctx; phoneId: string; sel: Map<string, PhoneEntry>; setSel: (m: Map<string, PhoneEntry>) => void; gallery?: boolean }) {
  const [path, setPath] = useState("recent");
  const [list, setList] = useState<PhoneEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [view, setView] = useState<"gallery" | "files">(gallery ? "gallery" : "files");
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const p = ctx.phones.find((x) => x.id === phoneId);
  const load = (to = path) => {
    setList(null); setErr(null);
    const req = to === "recent"
      ? loop.phoneFiles(p?.serial ?? "").then((fs: PhoneFile[]) => fs.map((f) => ({ ...f, dir: false })))
      : loop.phoneLs(phoneId, to);
    req.then(setList).catch((e) => {
      // A screenshot folder that doesn't exist on this brand: try the other one.
      if (to === "/sdcard/Pictures/Screenshots") return go("/sdcard/DCIM/Screenshots");
      setList([]); setErr(String(e));
    });
  };
  const go = (to: string) => { setPath(to); load(to); };
  useEffect(() => { load(); }, [phoneId]);
  useEffect(() => {
    if (path !== "recent" || !p?.serial || !list) return;
    const photos = list.filter((x) => x.kind === "image").slice(0, 24);
    Promise.all(photos.map(async (x) => [x.path, await loop.phoneFilePreview(p.serial, x.path).catch(() => "")] as const))
      .then((xs) => setPreviews((old) => ({ ...old, ...Object.fromEntries(xs.filter(([, src]) => src)) })));
  }, [list, path, p?.serial]);
  const shown = (list ?? []).filter((x) => hidden || !x.name.startsWith("."));
  const toggle = (x: PhoneEntry) => { const m = new Map(sel); m.has(x.path) ? m.delete(x.path) : m.set(x.path, x); setSel(m); };
  const allOn = shown.length > 0 && shown.every((x) => sel.has(x.path));
  const toggleAll = () => { const m = new Map(sel); shown.forEach((x) => (allOn ? m.delete(x.path) : m.set(x.path, x))); setSel(m); };
  return (
    <div className="step">
      <div className="pb-places">
        {gallery && <button className={`chip ${view === "gallery" ? "on" : ""}`} onClick={() => { setView("gallery"); if (path !== "recent") go("recent"); }}>相册</button>}
        {gallery && <button className={`chip ${view === "files" ? "on" : ""}`} onClick={() => setView("files")}>文件</button>}
        {PLACES.map(([l, to]) => <button key={to} className={`chip ${path === to || (to !== "recent" && to !== "/sdcard" && path.startsWith(to)) ? "on" : ""}`} onClick={() => go(to)}>{l}</button>)}
        <span style={{ flex: 1 }} />
        <label className="pb-hid"><input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />显示隐藏文件</label>
        <button className="btn sm gh" title="刷新" onClick={() => load()}>刷新</button>
      </div>
      <div className="pb-bar">
        {path === "recent" ? <span className="dim">最近 30 天的照片、截图和下载</span> : crumbs(path).map(([l, to], i, a) => (
          <span key={to} className="pb-cr">
            {i < a.length - 1 ? <button className="lnk" onClick={() => go(to)}>{l}</button> : <b>{l}</b>}
            {i < a.length - 1 && <span className="dim"><Icon name="chevronDown" size={13} /></span>}
          </span>
        ))}
        <span style={{ flex: 1 }} />
        {path !== "recent" && path !== "/sdcard" && <button className="btn sm gh" onClick={() => go(path.replace(/\/[^/]+$/, ""))}>上一级</button>}
        {shown.length > 0 && <button className="btn sm gh" onClick={toggleAll}>{allOn ? "取消全选" : "全选"}</button>}
      </div>
      {view === "gallery" && path === "recent" ? <div className="phone-gallery">
        <div className="phone-gallery-head"><span>最近相册素材</span><small>最近 30 天 · 点选后直接加入当前对话</small></div>
        {list === null && <div className="dim pb-e">读取中…</div>}
        {list && galleryItems(list, hidden).length === 0 && <div className="dim pb-e">最近没有照片或视频</div>}
        <div className="phone-gallery-grid">
          {galleryItems(list ?? [], hidden).map((x) => {
            const on = sel.has(x.path);
            return <button key={x.path} className={`phone-photo ${on ? "on" : ""}`} onClick={() => toggleEntry(x)} title={on ? "取消选择" : "选择素材"}>
              <span className="phone-photo-preview">{previews[x.path] ? <img src={previews[x.path]} alt="" /> : <Icon name="image" size={22} />}</span>
              <span className="phone-photo-name">{x.name}</span>
              {on && <b className="phone-photo-check"><Icon name="check" size={14}/></b>}
            </button>;
          })}
        </div>
      </div> : <div className="flist pb-list">
        {list === null && <div className="dim pb-e">读取中…</div>}
        {err && <div className="down pb-e">{err}</div>}
        {list && !err && shown.length === 0 && <div className="dim pb-e">{path === "recent" ? "手机上最近没有新文件" : "这个文件夹是空的"}</div>}
        {shown.map((x) => {
          const on = sel.has(x.path);
          return (
            <div key={x.path} className={`fi ${on ? "on" : ""} ${x.dir ? "dir" : ""}`} onClick={() => (x.dir ? go(x.path) : toggleEntry(x))} title={x.dir ? "打开文件夹" : "选中 / 取消"}>
              <span className="ck" onClick={(e) => { e.stopPropagation(); toggle(x); }} title={x.dir ? "选中整个文件夹" : ""}>{on ? <Icon name="check" size={13}/> : null}</span>
              <span><Icon name={ICON[x.kind]} size={18} /></span>
              <span className="nm">{x.name}{path === "recent" && <small>{x.path.replace("/sdcard/", "").replace(/\/[^/]+$/, "")}</small>}</span>
              <span className="dim mono" style={{ fontSize: 11 }}>{x.dir ? "文件夹" : fsize(x.size)}</span>
              <span className="dim" style={{ fontSize: 11 }}>{ago(x.modified * 1000)}</span>
              {x.dir ? <span className="dim pb-go"><Icon name="chevronDown" size={14} /></span> : <span />}
            </div>
          );
        })}
      </div>}
    </div>
  );

  function toggleEntry(x: PhoneEntry) {
    const m = new Map(sel); m.has(x.path) ? m.delete(x.path) : m.set(x.path, x); setSel(m);
  }
}

function galleryItems(list: PhoneEntry[], hidden: boolean) {
  return list.filter((x) => !x.dir && (x.kind === "image" || x.kind === "video") && (hidden || !x.name.startsWith(".")));
}

/**
 * 传文件 (computer ↔ phone) for one phone: pick or drop files and folders to send; browse the
 * phone's folders to copy files and folders over; what is going (progress, speed, cancel) and
 * this phone's 互传记录.
 */
export function FilesSheet({ ctx, phoneId, options, onClose }: { ctx: Ctx; phoneId: string; options?: FilesOptions; onClose: () => void }) {
  const p = ctx.phones.find((x) => x.id === phoneId);
  const importing = options?.mode === "import" && !!options.onImported;
  const [tab, setTab] = useState<"send" | "pull" | "log">(importing ? "pull" : "send");
  const [sel, setSel] = useState<Map<string, PhoneEntry>>(new Map());
  const [drop, setDrop] = useState(false);
  const [importBatch, setImportBatch] = useState<string | null>(null);
  const all = useTransfers();
  const mine = useMemo(() => all.filter((t) => t.phoneId === phoneId), [all, phoneId]);
  const going = mine.filter(active);
  const done = mine.filter((t) => !active(t));
  const imported = useRef(options?.onImported);
  imported.current = options?.onImported;
  useEffect(() => {
    if (!importBatch || !imported.current) return;
    const rows = mine.filter((t) => t.batch === importBatch);
    if (!rows.length || rows.some(active)) return;
    setImportBatch(null);
    const paths = rows.filter((t) => t.status === "done" && t.localPath).map((t) => t.localPath);
    if (paths.length) {
      imported.current(paths);
      ctx.toast(`已添加到当前对话 · ${paths.length} 个文件`);
    } else {
      ctx.toast("手机文件没有成功导入", true);
    }
  }, [all, importBatch, mine, ctx]);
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
  if (!p) return null;
  const pick = async (directory = false) => {
    const r = await open({ multiple: true, directory });
    if (r) sendToPhone(ctx, p.id, Array.isArray(r) ? r : [r]);
  };
  // A file or folder inside a picked folder goes with that folder.
  const picked = [...sel.values()].filter((x) => ![...sel.values()].some((d) => d.dir && d.path !== x.path && x.path.startsWith(`${d.path}/`)));
  const pull = async () => {
    const xs = picked;
    try {
      const ts = await loop.transferPull(p.id, xs.map((x) => ({ path: x.path, size: x.size, dir: x.dir })));
      addTransfers(ts);
      setSel(new Map());
      if (importing && ts[0]) {
        setImportBatch(ts[0].batch);
        ctx.toast(`正在导入当前对话 · ${ts.length} 项`);
      } else {
        ctx.toast(`开始复制到电脑 · ${ts.length} 项 · 放在「下载/Loop」`);
      }
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  const reveal = (t: Transfer) => revealItemInDir(t.localPath).catch((e) => ctx.toast(String(e), true));
  const g = totals(going);
  const nDirs = picked.filter((x) => x.dir).length;
  return (
    <Sheet icon={importing ? "＋" : "⇅"} title={importing ? `从 ${p.name} 添加到当前对话` : `和 ${p.name} 互传文件`} sub={importing ? "选中的文件会直接挂到这条消息，不需要再去下载目录查找" : `图片、视频、文档、整个文件夹都可以 · 文字用 ${MOD}C / ${MOD}V`} width={780} onClose={onClose}
      foot={<>
        <span className="nt">{importing ? (importBatch ? "导入完成后会自动出现在对话输入区" : "手机文件会先复制到电脑，再自动加入当前消息") : "传到手机的在手机「下载/Loop」；传到电脑的在「下载/Loop」"}</span><span className="sp" />
        {tab === "pull" && sel.size > 0 && <>
          <button className="btn gh" onClick={() => setSel(new Map())}>清除选择</button>
          <button className="btn pri" onClick={pull}>{importing ? "添加" : "复制"} {picked.length} 项{importing ? "到当前对话" : "到电脑"}{nDirs ? `（含 ${nDirs} 个文件夹）` : ""}</button>
        </>}
        <button className="btn gh" onClick={onClose}>关闭</button>
      </>}
    >
      <div className="seg" style={{ marginBottom: 14 }}>
        {!importing && <button className={tab === "send" ? "on" : ""} onClick={() => setTab("send")}>电脑到手机</button>}
        <button className={tab === "pull" ? "on" : ""} onClick={() => setTab("pull")}>{importing ? "手机素材" : "手机到电脑"}</button>
        <button className={tab === "log" ? "on" : ""} onClick={() => setTab("log")}>互传记录{done.length ? ` · ${done.length}` : ""}</button>
      </div>

      {going.length > 0 && (
        <div className="step">
          <div className="lab">正在传 · {going.length} 项 · {fsize(g.done)} / {fsize(g.size)}<span style={{ flex: 1 }} />
            <button className="btn sm gh" onClick={() => [...new Set(going.map((t) => t.batch))].forEach((b) => loop.transferCancel(b))}>全部取消</button>
          </div>
          <div className="xfl">{going.map((t) => <Row key={t.id} t={t} onReveal={reveal} />)}</div>
        </div>
      )}

      {tab === "send" && (
        <div className="step">
          <div className={`addp ${drop ? "drop" : ""}`} style={{ marginTop: 0, padding: 22 }} onClick={() => pick(false)}>把文件或文件夹拖到这里，或点击选择文件<small>也可以在接管时直接拖到手机画面上 · 同名的不会被覆盖</small></div>
          <div style={{ marginTop: 8, textAlign: "center" }}><button className="btn sm gh" onClick={() => pick(true)}>选择文件夹…</button></div>
        </div>
      )}

      {tab === "pull" && <PhoneBrowser ctx={ctx} phoneId={p.id} sel={sel} setSel={setSel} gallery={importing} />}

      {tab === "log" && (
        <div className="step">
          <div className="lab">和 {p.name} 的互传记录<small>最近 200 条</small><span style={{ flex: 1 }} />
            {done.length > 0 && <button className="btn sm gh danger" onClick={() => clearTransfers(p.id).then(() => ctx.toast(`和 ${p.name} 的互传记录已清空`)).catch((e) => ctx.toast(String(e), true))}>清空记录</button>}
          </div>
          <div className="xfl">
            {done.map((t) => <Row key={t.id} t={t} onReveal={reveal} />)}
            {done.length === 0 && <div className="dim" style={{ padding: "8px 2px" }}>和这部手机还没有互传记录</div>}
          </div>
        </div>
      )}
    </Sheet>
  );
}
