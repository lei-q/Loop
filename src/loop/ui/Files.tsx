import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { invoke, listen } from "../transport";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ago, loop, PhoneEntry, PairedDevice, Transfer } from "../api";
import type { Ctx, FilesOptions } from "../LoopApp";
import { attachFiles, visibleDraft, trackImport } from "./fileDraft";
import { bindDrops, dragFiles, type Payload } from "./fileDrag";
import { useChat } from "../pages/chatStore";
import { readSession } from "../operations";
import "./files.css";
import { Icon } from "./icons";

const ICON: Record<string, "image" | "folder" | "file"> = { image: "image", video: "image", doc: "file", folder: "folder" };
export const fsize = (n: number) =>
  n >= 1 << 30
    ? `${(n / (1 << 30)).toFixed(2)} GB`
    : n >= 1 << 20
      ? `${(n / (1 << 20)).toFixed(1)} MB`
      : n >= 1024
        ? `${Math.round(n / 1024)} KB`
        : `${n} B`;
const kindOf = (name: string) =>
  /\.(jpe?g|png|webp|gif|heic|bmp)$/i.test(name) ? "image" : /\.(mp4|mov|3gp|mkv|webm|m4v)$/i.test(name) ? "video" : "doc";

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
  if (i >= 0 && (!active(items[i]) || (items[i].status === "running" && (t.status === "queued" || items[i].done > t.done))))
    return;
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

function refreshTransfers() {
  return loop
    .transfers(1000)
    .then((rows) => {
      const known = new Set(items.map((t) => t.id));
      items = [...items, ...rows.filter((t) => !known.has(t.id))];
      rows.filter((t) => known.has(t.id) && !active(t)).forEach(upsert);
      changed();
    })
    .catch(() => {});
}
function start() {
  if (started) return;
  started = true;

  listen<Transfer>("loop://transfer", (e) => upsert(e.payload))
    .catch(() => {})
    .then(refreshTransfers);
}

export function useTransfers(): Transfer[] {
  start();
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => items,
  );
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

/** Progress of a set of transfers as one number (bytes). */
function totals(ts: { size: number; done: number; status: string }[]) {
  const size = ts.reduce((a, t) => a + t.size, 0);
  const done = ts.reduce((a, t) => a + (t.status === "done" ? t.size : t.done), 0);
  return { size, done, pct: size ? Math.min(100, Math.round((done / size) * 100)) : 0 };
}

/** Title bar chip while anything is transferring: overall percent; click opens 传文件. */
export function TransferChip({ ctx }: { ctx: Ctx }) {
  const all = useTransfers();
  const going = all.filter(active);
  const pending = useJobs().filter((j) => j.status === "running");
  if (!going.length && !pending.length) return null;
  const { pct } = totals([...going, ...pending]);
  return (
    <button className="tbb" title="正在传输的文件" onClick={() => ctx.files("", { mode: "history" })}>
      <Icon name="upload" size={15} />
      {going.length + pending.length} 个文件 {pct}%
      <span className="tb-prog">
        <i style={{ width: `${pct}%` }} />
      </span>
    </button>
  );
}

function Row({ t, onReveal, ctx }: { ctx: Ctx; t: Transfer; onReveal: (t: Transfer) => void }) {
  const pct = t.size
    ? Math.min(100, Math.round(((t.status === "done" ? t.size : t.done) / t.size) * 100))
    : t.status === "done"
      ? 100
      : 0;
  const rate = bps(t.id);
  const left = rate > 0 ? Math.max(0, (t.size - t.done) / rate) : null;
  const dir = t.direction === "up" ? `发送到 ${t.phoneName || "手机"}` : `来自 ${t.phoneName || "手机"}`;
  return (
    <div className={`xf ${t.status}`}>
      <span className="xf-ic">
        <Icon name={ICON[t.folder ? "folder" : kindOf(t.name)]} size={19} />
      </span>
      <div className="xf-main">
        <div className="xf-top">
          <span className="xf-nm" title={t.direction === "up" ? t.remotePath : t.localPath}>
            {t.name}
          </span>
          <span className="dim xf-dir">{dir}</span>
        </div>
        {active(t) ? (
          <>
            <div className="xf-bar">
              <i className={t.status === "queued" ? "wait" : ""} style={{ width: `${t.status === "queued" ? 0 : pct}%` }} />
            </div>
            <div className="xf-meta dim">
              {t.status === "queued" ? "排队中" : `${fsize(t.done)} / ${fsize(t.size)} · ${pct}%`}
              {t.status === "running" &&
                rate > 0 &&
                ` · ${fsize(rate)}/s${left != null && left > 1 ? ` · 还要 ${left > 90 ? `${Math.round(left / 60)} 分钟` : `${Math.round(left)} 秒`}` : ""}`}
            </div>
          </>
        ) : (
          <div className="xf-meta dim">
            {t.status === "done" ? (
              <span className="up">
                <Icon name="check" size={14} /> 完成
              </span>
            ) : t.status === "cancelled" ? (
              "已取消"
            ) : (
              <span className="down">
                <Icon name="close" size={14} /> 失败：{t.error || "未知原因"}
              </span>
            )}
            {" · "}
            {t.folder ? `文件夹 · ${t.files} 个文件 · ` : ""}
            {fsize(t.size)} · {ago(t.endedAt ?? t.createdAt)}
          </div>
        )}
      </div>
      {active(t) ? (
        <button className="btn sm gh" title="取消这个文件" onClick={() => loop.transferCancel(t.id)}>
          取消
        </button>
      ) : t.status === "done" && t.direction === "down" ? (
        <button className="btn sm gh" onClick={() => onReveal(t)}>
          显示位置
        </button>
      ) : t.status !== "done" ? (
        <button className="btn sm" onClick={() => retry(ctx, t)}>
          重试
        </button>
      ) : (
        <span />
      )}
    </div>
  );
}

type Asset = { name: string; path: string; size: number; from: string; at: number; id?: string; owner?: string; route?: string };
type Job = Asset & { id: string; outgoing: boolean; done: number; status: string; error?: string };
type Session = { id: string; url: string; svg: string; expires: number };
type Device = { id: string; name: string };
const exchange = <T,>(op: string, data: Record<string, unknown> = {}) => invoke<T>("loop_exchange", { op, data });
const leaf = (s: string) => s.split(/[\\/]/).pop() || s;
let jobs: Job[] = [];
let paired: PairedDevice[] = [];
let recent: Asset[] = readSession("loop.file.local", []);
const markRead = () => {
  jobs = [...jobs];
  notify();
};
const notify = () => subs.forEach((f) => f());
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
};
const useJobs = () => useSyncExternalStore(subscribe, () => jobs);
function useDevices(ctx: Ctx) {
  const mobile = useSyncExternalStore(subscribe, () => paired);
  return [
    ...ctx.phones.map((p) => ({ name: p.name, id: p.id })),
    ...mobile.map((p) => ({ id: "paired:" + p.id, name: p.name + " · 个人" })),
  ];
}
function remember(paths: string[]) {
  recent = [
    ...paths.map((path) => ({ path, name: leaf(path), from: "本机", at: Date.now(), size: 0 })),
    ...recent.filter((a) => !paths.includes(a.path)),
  ].slice(0, 200);
  sessionStorage.setItem("loop.file.local", JSON.stringify(recent));
  notify();
}
const readIds = () => new Set<string>(JSON.parse(localStorage.getItem("loop.file.read") || "[]"));
function useAssets() {
  const all = useTransfers();
  const local = useSyncExternalStore(subscribe, () => recent);
  const remote = useJobs();
  return useMemo(() => {
    const list: Asset[] = [
      ...remote.filter((j) => !j.outgoing && j.status === "done"),
      ...local,
      ...all
        .filter((t) => t.status === "done" && !t.folder)
        .map((t) => ({
          id: t.direction === "down" ? t.id : undefined,
          name: leaf(t.localPath),
          path: t.localPath,
          at: t.endedAt || t.createdAt,
          from: t.direction === "down" ? t.phoneName : "本机",
          size: t.size,
        })),
    ];
    const used = new Set<string>();
    return list
      .sort((a, b) => Number(!!b.id) - Number(!!a.id) || b.at - a.at)
      .filter((a) => !!a.path && !used.has(a.path) && used.add(a.path))
      .sort((a, b) => b.at - a.at);
  }, [all, remote, local]);
}
export function FilesButton({ ctx, open }: { ctx: Ctx; open: boolean }) {
  const read = readIds();
  const count = useAssets().filter((a) => a.id && !read.has(a.id)).length;
  return (
    <button className={open ? "it on" : "it"} title="文件" onClick={() => ctx.files("", { mode: count ? "inbox" : "recent" })}>
      <Icon name="folder" size={22} />
      文件{count > 0 && <span className="rdot" title={count + " 个新文件"} />}
    </button>
  );
}

// Wait on ids, independent of panel lifetime, navigation or upload order.
async function pull(phone: string, entries: PhoneEntry[], stage: boolean) {
  const rows = await loop.transferPull(phone, entries, stage);
  addTransfers(rows);
  return new Promise<Transfer[]>((resolve) => {
    const check = () => {
      const current = rows.map((r) => items.find((t) => t.id === r.id));
      if (current.some((t) => t && active(t))) return;
      subs.delete(check);
      resolve(current.filter((t): t is Transfer => !!t && t.status === "done"));
    };
    subs.add(check);
    check();
  });
}
export async function sendFilesToDevice(ctx: Ctx, id: string, paths: string[]) {
  if (id.startsWith("paired:")) {
    await exchange("send", { device: id.slice(7), paths });
    ctx.toast("已排队，个人设备在线后可接收");
  } else {
    const rows = await loop.transferSend(id, paths);
    addTransfers(rows);
    ctx.toast("正在发送到 " + (rows[0]?.phoneName || "手机") + " · " + rows.length + " 个文件");
  }
}
export async function deliver(ctx: Ctx, payload: Payload, targets: string[], draft = visibleDraft()) {
  const chat = targets.includes("draft");
  const count = "paths" in payload ? payload.paths.length : payload.entries.length;
  if (!count) return;
  if (chat && !draft) return ctx.toast("请先打开要添加的对话", true);
  if ("phone" in payload && targets.includes(payload.phone)) return ctx.toast("请选择另一台设备", true);
  if (chat && "phone" in payload && payload.entries.some((e) => e.dir)) return ctx.toast("请打开文件夹，选择要添加的文件", true);
  if ("phone" in payload && payload.phone.startsWith("paired:")) {
    let pending = 0;
    for (const entry of payload.entries) {
      try {
        const path = await exchange<string | null>("request", {
          device: payload.phone.slice(7),
          id: entry.path,
          route: "album:" + JSON.stringify({ targets, draft }),
        });
        if (path) await deliver(ctx, { paths: [path] }, targets, draft);
        else pending++;
      } catch (e) {
        ctx.toast(String(e), true);
      }
    }
    if (pending) ctx.toast("已请求 " + pending + " 个原件，请保持移动版打开");
    return;
  }
  if (chat && draft) trackImport(draft, count);
  try {
    const paths =
      "paths" in payload
        ? payload.paths
        : (await pull(payload.phone, payload.entries, !targets.includes("desktop"))).map((t) => t.localPath);
    if (!paths.length) return ctx.toast("传输未完成，请查看传输记录", true);
    if (paths.length < count) ctx.toast("部分文件未传完，请查看传输记录", true);
    if (chat && draft) attachFiles(ctx, draft, paths);
    if (targets.includes("desktop")) {
      if ("paths" in payload) await exchange("save", { paths });
      ctx.toast("已保存到下载目录的 Loop 文件夹");
    }
    await Promise.all(
      targets
        .filter((t) => t !== "draft" && t !== "desktop")
        .map((id) => sendFilesToDevice(ctx, id, paths).catch((e) => ctx.toast(String(e), true))),
    );
  } catch (e) {
    ctx.toast(String(e), true);
  } finally {
    if (chat && draft) trackImport(draft, -count);
  }
}
function retry(ctx: Ctx, t: Transfer) {
  if (t.direction === "up") return void sendFilesToDevice(ctx, t.phoneId, [t.localPath]).catch((e) => ctx.toast(String(e), true));
  void loop
    .transferPull(t.phoneId, [{ path: t.remotePath, size: t.size, dir: t.folder }])
    .then(addTransfers)
    .catch((e) => ctx.toast(String(e), true));
}

export function FileBridge({ ctx }: { ctx: Ctx }) {
  const ref = useRef(ctx);
  ref.current = ctx;
  const [drag, set] = useState<Payload | null>(null);
  const devices = useDevices(ctx);
  useEffect(() => {
    let hot: HTMLElement | null = null;
    const unbind = bindDrops((payload, x, y, end) => {
      hot?.classList.remove("file-hot");
      hot = payload ? document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-file-target]") || null : null;
      if (!end) hot?.classList.add("file-hot");
      set(end ? null : payload);
      const target = hot?.dataset.fileTarget;
      if (end && target && payload) void deliver(ref.current, payload, [target]);
    });
    return () => {
      unbind();
      hot?.classList.remove("file-hot");
    };
  }, []);
  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout>;
    let cycle = 0;
    let previous = "";
    const sync = async () => {
      if (dead) return;
      if (cycle++ % 5 === 0) {
        void loop
          .pairedDevices()
          .then((d) => {
            if (!dead) {
              paired = d;
              notify();
            }
          })
          .catch(() => {});
        if (items.some(active)) void refreshTransfers();
      }
      try {
        const next = await exchange<Job[]>("list");
        if (dead) return;
        if (Array.isArray(next)) {
          const signature = JSON.stringify(next);
          if (signature !== previous) {
            previous = signature;
            jobs = next;
            notify();
          }
          for (const job of jobs) {
            if (job.outgoing || job.status !== "done" || !job.route) continue;
            const route = await exchange<string>("claim", { id: job.id });
            if (route.startsWith("album:")) {
              const { targets, draft } = JSON.parse(route.slice(6));
              void deliver(ref.current, { paths: [job.path] }, targets, draft);
            } else if (route)
              void deliver(ref.current, { paths: [job.path] }, [route.startsWith("draft:") ? "draft" : route], route.slice(6));
          }
        }
      } catch {
        /* offline */
      }
      if (!dead) timer = setTimeout(sync, 2000);
    };
    void sync();
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, []);
  if (!drag) return null;
  const n = "paths" in drag ? drag.paths.length : drag.entries.length;
  return (
    <div className="file-strip">
      <b>拖入 {n} 项</b>
      {visibleDraft() && <span data-file-target="draft">对话草稿</span>}
      {"phone" in drag && <span data-file-target="desktop">下载到本机</span>}
      {devices
        .filter((d) => !("phone" in drag) || d.id !== drag.phone)
        .map((d) => (
          <span key={d.id} data-file-target={d.id}>
            {d.name}
          </span>
        ))}
    </div>
  );
}

const cache = new Map<string, [string, number]>();
function Thumb({ serial, file, large = false }: { serial: string; file: PhoneEntry; large?: boolean }) {
  const node = useRef<HTMLSpanElement>(null);
  const key = [serial, file.path, file.modified, large].join("|");
  const [value, set] = useState(cache.get(key));
  useEffect(() => {
    if (!node.current || value) return;
    let alive = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      const result = serial.startsWith("paired:")
        ? exchange<[string, number]>("poster", { device: serial.slice(7), id: file.path })
        : loop.phoneFilePreview(serial, file.path, large);
      result
        .then((v) => {
          if (cache.size >= 160) cache.delete(cache.keys().next().value!);
          if (!file.path.startsWith("photo-")) cache.set(key, v);
          if (alive) set(v);
        })
        .catch(() => {
          if (alive) set(["", 0]);
        });
    });
    observer.observe(node.current);
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [key, value]);
  const seconds = Math.round((value?.[1] || 0) / 1000);
  return (
    <span ref={node} className="fx-thumb">
      {value?.[0] ? <img draggable={false} src={value[0]} alt={file.name} /> : <small>{value ? "无法预览" : "…"}</small>}
      {file.kind === "video" && (
        <em>▶ {seconds ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "视频"}</em>
      )}
    </span>
  );
}
const positions = new Map<string, number>();
function Album({ ctx, id, select }: { ctx: Ctx; id: string; select: (v: Payload | null) => void }) {
  const personal = id.startsWith("paired:");
  const p = personal ? { serial: id } : ctx.phones.find((p) => p.id === id);
  const [path, go] = useState("");
  const [filter, setFilter] = useState("全部");
  const [list, set] = useState<PhoneEntry[]>();
  const [chosen, choose] = useState<PhoneEntry[]>([]);
  const [zoom, show] = useState<PhoneEntry>();
  const [error, fail] = useState("");
  const [revision, update] = useState(0);
  const area = useRef<HTMLDivElement>(null);
  const key = id + "|" + path + "|" + filter;
  const [limit, more] = useState(96);
  useEffect(() => {
    if (!p) {
      select(null);
      return;
    }
    let alive = true;
    set(undefined);
    fail("");
    choose([]);
    select(null);
    const req = personal
      ? exchange<PhoneEntry[]>("album", { device: id.slice(7) })
      : path
        ? loop.phoneLs(id, path)
        : loop.phoneFiles(p.serial).then((l) => l.filter((f) => f.kind !== "doc").map((f) => ({ ...f, dir: false })));
    req
      .then((l) => {
        if (alive) set(l);
      })
      .catch((e) => {
        if (alive) fail(String(e));
      });
    const timer = personal
      ? setInterval(() => {
          exchange<PhoneEntry[]>("album", { device: id.slice(7) })
            .then((rows) => {
              if (!alive || !Array.isArray(rows)) return;
              set((prev) => (prev?.length === rows.length && rows.every((r, i) => prev[i].path === r.path) ? prev : rows));
              const ids = new Set(rows.map((r) => r.path));
              choose((prev) => prev.filter((r) => ids.has(r.path)));
              show((prev) => (prev && !ids.has(prev.path) ? undefined : prev));
            })
            .catch(() => {});
        }, 3000)
      : undefined;
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id, path, p?.serial, revision]);
  useEffect(() => {
    if (!list) return;
    const offset = positions.get(key) || 0;
    more(Math.max(96, Math.ceil(offset / 20) + 96));
    const frame = requestAnimationFrame(() => {
      if (area.current) area.current.scrollTop = offset;
    });
    return () => cancelAnimationFrame(frame);
  }, [list, key]);
  useEffect(() => {
    if (personal) select(chosen.length ? { phone: id, entries: chosen } : null);
  }, [chosen, id, personal, select]);
  const filtered = useMemo(
    () =>
      list?.filter(
        (f) =>
          path ||
          filter === "全部" ||
          (filter === "截图"
            ? /screenshots?|截[屏图]/i.test(f.path + " " + f.name)
            : filter === "视频"
              ? f.kind === "video"
              : f.kind === "image"),
      ) || [],
    [list, path, filter],
  );
  if (!p)
    return <div className="fx-empty">接入 Android 手机后可直接浏览相册。使用 iPhone 或其他个人设备时，先配对移动版，再在手机上允许浏览。</div>;
  const toggle = (file: PhoneEntry) => {
    const next = chosen.some((c) => c.path === file.path) ? chosen.filter((f) => f.path !== file.path) : [...chosen, file];
    choose(next);
    select(next.length ? { phone: id, entries: next } : null);
  };
  let date = "";
  return (
    <>
      <div className="fx-tools">
        {["全部", "照片", "视频", "截图", "文件"]
          .filter((label) => !personal || label !== "文件")
          .map((label) => (
            <button
              key={label}
              className="btn sm gh"
              aria-pressed={path ? label === "文件" : filter === label}
              onClick={() => {
                if (label === "文件") go("/sdcard");
                else {
                  go("");
                  setFilter(label);
                }
              }}
            >
              {label}
            </button>
          ))}
        <span className="sp" />
        <button className="btn sm gh" onClick={() => update(revision + 1)}>
          刷新
        </button>
      </div>
      {path && (
        <div className="fx-tools">
          <button className="btn sm" onClick={() => go(path.slice(0, path.lastIndexOf("/")))}>
            返回
          </button>
          <small>{path}</small>
        </div>
      )}
      <div
        className="fx-scroll"
        ref={area}
        onScroll={(e) => {
          const a = e.currentTarget;
          positions.set(key, a.scrollTop);
          if (a.scrollHeight - a.scrollTop - a.clientHeight < 360) more((l) => l + 96);
        }}
      >
        {(!list || !filtered.length) && (
          <div className="fx-empty">
            {error ||
              (!list ? "正在读取手机…" : personal ? "在移动版「文件」中允许浏览 10 分钟，或共享指定选片。" : "这里没有文件")}
          </div>
        )}
        <div className={path ? "fx-list" : "fx-grid"}>
          {filtered.slice(0, limit).map((f) => {
            const label = new Date(f.modified * 1000).toLocaleDateString("zh-CN", {
              year: "numeric",
              month: "long",
              day: "numeric",
            });
            const header = !path && date !== label;
            date = label;
            const index = chosen.findIndex((c) => c.path === f.path);
            return (
              <div className="fx-cell" key={f.path}>
                {header && <b>{label}</b>}
                <div
                  className="fx-item"
                  aria-selected={index >= 0}
                  title={f.name + " · " + fsize(f.size)}
                  onPointerDown={dragFiles({ phone: id, entries: index >= 0 ? chosen : [f] })}
                >
                  <button className="fx-main" onClick={() => (f.dir ? go(f.path) : toggle(f))}>
                    {path ? (
                      <>
                        <Icon name={ICON[f.kind]} />
                        <span>{f.name}</span>
                        <small>{f.dir ? "打开" : fsize(f.size)}</small>
                      </>
                    ) : (
                      <Thumb key={key + f.path + f.modified} serial={p.serial} file={f} />
                    )}
                  </button>
                  <button className="fx-tick" aria-label={"选择 " + f.name} onClick={() => toggle(f)}>
                    {index < 0 ? "" : index + 1}
                  </button>
                  {!path && (
                    <button className="fx-zoom" onClick={() => show(f)}>
                      放大
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {filtered.length > limit && (
          <button className="btn sm" onClick={() => more(limit + 96)}>
            显示更多
          </button>
        )}
      </div>
      {zoom && (
        <div className="fx-preview">
          <button className="btn" onClick={() => show(undefined)}>
            返回相册
          </button>
          <Thumb key={zoom.path} file={zoom} serial={p.serial} large />
          <span>
            {zoom.name} · {fsize(zoom.size)}
          </span>
          <button
            className="btn"
            onClick={() => {
              toggle(zoom);
              show(undefined);
            }}
          >
            {chosen.includes(zoom) ? "取消选择" : "选中"}
          </button>
        </div>
      )}
    </>
  );
}

function Scan({
  ctx,
  devices,
  paths,
  draft,
  initial,
}: {
  ctx: Ctx;
  devices: Device[];
  paths: string[];
  draft?: string;
  initial: string;
}) {
  const [boundDraft] = useState(draft);
  const [target, set] = useState(paths.length ? "download" : initial || (draft ? "draft" : "inbox"));
  const [session, ready] = useState<Session>();
  const [generation, renew] = useState(0);
  const [error, fail] = useState("");
  const [now, tick] = useState(Date.now);
  const route = target === "draft" && boundDraft ? "draft:" + boundDraft : target;
  useEffect(() => {
    let closed = false;
    let key = "";
    const revoke = () => {
      if (key) void exchange("revoke", { id: key }).catch(() => {});
    };
    ready(undefined);
    fail("");
    if (route === "draft") return;
    exchange<Session>("open", { route, paths: route === "download" ? paths : [] })
      .then((r) => {
        key = r.id;
        if (closed) revoke();
        else ready(r);
      })
      .catch((e) => fail(String(e)));
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => {
      closed = true;
      clearInterval(timer);
      revoke();
    };
  }, [route, generation]);
  return (
    <div className="fx-scroll fx-scan">
      {paths.length ? (
        <b>扫码取走 {paths.length} 个文件</b>
      ) : (
        <label>
          接收位置{" "}
          <select value={target} onChange={(e) => set(e.target.value)}>
            <option value="inbox">最近收到</option>
            {boundDraft && <option value="draft">{boundDraft === draft ? "当前对话草稿" : "原对话草稿"}</option>}
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {error || (session && now >= session.expires) ? (
        <>
          <p>{error || "二维码已过期"}</p>
          <button className="btn sm" onClick={() => renew(generation + 1)}>
            重新生成
          </button>
        </>
      ) : !session ? (
        <p>正在创建临时通道…</p>
      ) : (
        <>
          <img alt="局域网临时二维码" src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(session.svg)} />
          <div>同一 Wi-Fi 下扫码 · 剩余 {Math.ceil((session.expires - now) / 1000)} 秒</div>
          <button
            className="btn sm"
            onClick={() =>
              writeText(session.url)
                .then(() => ctx.toast("链接已复制"))
                .catch((e) => ctx.toast(String(e), true))
            }
          >
            复制临时链接
          </button>
        </>
      )}
      <p className="dim">
        仅在可信局域网使用。链接持有者可{paths.length ? "下载选中的文件" : "向所选位置发送文件"}
        。关闭此页立即撤销，传输中请保持打开。
      </p>
    </div>
  );
}

function LocalPreview({ asset }: { asset: Asset }) {
  const [src, set] = useState("");
  useEffect(() => {
    let live = true;
    loop
      .localMediaPreview(asset.path)
      .then((s) => {
        if (live) set(s);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [asset.path]);
  return src ? (
    src.startsWith("data:video/") ? (
      <video controls preload="metadata" src={src} />
    ) : (
      <img src={src} alt={asset.name} />
    )
  ) : (
    <Icon name="file" size={36} />
  );
}

export function FilesSheet({
  ctx,
  phoneId,
  options,
  onClose,
}: {
  ctx: Ctx;
  phoneId: string;
  options?: FilesOptions;
  onClose: () => void;
}) {
  type Tab = NonNullable<FilesOptions["mode"]>;
  const [tab, choose] = useState<Tab>(options?.mode || "album");
  const devices = useDevices(ctx);
  const [preferred, switchPhone] = useState(phoneId || localStorage.getItem("loop.album") || "");
  const phone = devices.find((p) => p.id === preferred)?.id || (phoneId ? "" : devices[0]?.id) || "";
  const [payload, select] = useState<Payload | null>(options?.paths ? { paths: options.paths } : null);
  const [targets, target] = useState<string[]>([]);
  const [preview, view] = useState<Asset>();
  const [stars, star] = useState<Asset[]>(() => JSON.parse(localStorage.getItem("loop.file.stars") || "[]"));
  const [query, search] = useState("");
  const chat = useChat();
  const draft = !chat.sel && chat.context ? "context." + chat.context.key : "thread." + chat.sel;
  const all = useTransfers();
  const assets = useAssets();
  const jobs = useJobs();
  const count = payload ? ("paths" in payload ? payload.paths.length : payload.entries.length) : 0;
  const paths = payload && "paths" in payload ? payload.paths : [];
  const change = (t: Tab) => {
    choose(t);
    select(null);
    view(undefined);
    target([]);
    search("");
  };
  const list = (tab === "favorites" ? stars : tab === "inbox" ? assets.filter((a) => a.id) : assets).filter((a) =>
    (a.name + " " + a.from).toLowerCase().includes(query.toLowerCase()),
  );
  const [read, seen] = useState(readIds);
  useEffect(() => {
    if (tab !== "inbox" && tab !== "recent") return;
    const ids = assets.flatMap((a) => (a.id ? [a.id] : []));
    if (ids.some((id) => !read.has(id))) {
      const next = new Set([...ids, ...read].slice(0, 3000));
      localStorage.setItem("loop.file.read", JSON.stringify([...next]));
      seen(next);
      markRead();
    }
  }, [tab, assets, read]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open],.sheet2,.apv")) {
        e.preventDefault();
        if (preview) view(undefined);
        else onClose();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose, preview]);
  const reveal = (path: string) => revealItemInDir(path).catch(() => ctx.toast("找不到原文件", true));
  const chooseLocal = async (directory = false) => {
    try {
      const result = await open({ multiple: true, directory });
      if (!result) return;
      const paths = Array.isArray(result) ? result : [result];
      if (!directory) remember(paths);
      if (tab === "album" && phone) void deliver(ctx, { paths }, [phone]);
      else select({ paths });
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  const send = (to: string[]) => {
    if (!payload) return;
    if (to.includes("draft") && "phone" in payload && payload.entries.some((x) => x.dir))
      return ctx.toast("请打开文件夹，选择要添加的文件", true);
    void deliver(ctx, payload, to, draft);
    if (to.includes("draft")) {
      if (!visibleDraft()) ctx.go({ page: "chat" });
      onClose();
    } else change("history");
  };
  const local = ["recent", "inbox", "favorites"].includes(tab);
  const tabs = [
    ["recent", "最近"],
    ["inbox", "收到"],
    ["album", "相册"],
    ["favorites", "收藏"],
    ["qr", "扫码"],
    ["history", "记录"],
  ] as const;
  return (
    <aside aria-label="文件" className="fx-panel">
      <header>
        <h3>{tab === "album" ? "相册与文件" : tab === "send" ? "发送到设备" : "文件"}</h3>
        <span className="sp" />
        <button
          className="btn sm gh"
          onClick={() => {
            onClose();
            ctx.go({ page: "settings", tab: "mobile" });
          }}
        >
          配对个人设备
        </button>
        <button className="ibtn" aria-label="关闭文件" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      <nav>
        {tabs.map(([t, label]) => (
          <button key={t} className="btn sm gh" aria-pressed={tab === t} onClick={() => change(t)}>
            {label}
          </button>
        ))}
      </nav>
      {tab === "album" && (
        <>
          <div className="fx-tools">
            <select
              aria-label="选择手机"
              value={phone}
              onChange={(e) => {
                select(null);
                target([]);
                switchPhone(e.target.value);
                localStorage.setItem("loop.album", e.target.value);
              }}
            >
              {!phone && <option value="">选择在线手机</option>}
              {devices.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {phone && (
              <>
                <button data-file-target={phone} className="btn sm" onClick={() => chooseLocal()}>
                  发到这台手机
                </button>
                {!phone.startsWith("paired:") && (
                  <button className="btn sm gh" onClick={() => chooseLocal(true)}>
                    发文件夹
                  </button>
                )}
              </>
            )}
          </div>
          <Album key={phone} ctx={ctx} id={phone} select={select} />
        </>
      )}
      {tab === "qr" && (
        <Scan ctx={ctx} devices={devices} paths={paths} draft={visibleDraft() ? draft : undefined} initial={phoneId} />
      )}
      {tab === "history" && (
        <div className="fx-scroll">
          {!all.length && !jobs.length && <div className="fx-empty">还没有传输记录</div>}
          {jobs.map((j) => (
            <div className="fx-line" key={j.id}>
              <span>
                {j.name}
                <small>
                  {j.outgoing ? "发送到 " : "来自 "}
                  {j.from} · {fsize(j.done)} / {fsize(j.size)} ·{" "}
                  {j.error ||
                    ({ done: "已完成", waiting: "等待接收", running: "传输中", cancelled: "已取消" } as Record<string, string>)[
                      j.status
                    ]}
                </small>
              </span>
              {j.status === "done" ? (
                <button className="btn sm" onClick={() => reveal(j.path)}>
                  显示位置
                </button>
              ) : (
                j.status !== "cancelled" && (
                  <button
                    className="btn sm"
                    onClick={() => exchange("cancel", { id: j.id }).catch((e) => ctx.toast(String(e), true))}
                  >
                    取消
                  </button>
                )
              )}
            </div>
          ))}
          {all.map((t) => (
            <Row ctx={ctx} key={t.id} t={t} onReveal={(t) => reveal(t.localPath)} />
          ))}
          {!!all.length && (
            <button
              className="btn sm"
              onClick={() => new Set(all.map((t) => t.phoneId)).forEach((id) => void clearTransfers(id))}
            >
              清除已结束的手机记录
            </button>
          )}
        </div>
      )}
      {local && (
        <>
          {tab === "recent" && (
            <div className="fx-tools fx-sources">
              {devices.map((d) => (
                <button
                  key={d.id}
                  className="btn sm"
                  data-file-target={d.id}
                  onClick={() => {
                    switchPhone(d.id);
                    change("album");
                  }}
                >
                  <Icon name="devices" size={14} />
                  {d.name}
                </button>
              ))}
            </div>
          )}
          <div className="fx-tools">
            <input placeholder="按名称或来源查找" value={query} onChange={(e) => search(e.target.value)} />
            <button className="btn sm" onClick={() => chooseLocal()}>
              本机文件
            </button>
          </div>
          <div className="fx-scroll">
            {!list.length && (
              <div className="fx-empty">
                {query
                  ? "没有匹配的文件"
                  : tab === "favorites"
                    ? "打开文件详情可以收藏"
                    : "还没有文件。可以连接手机或在同一 Wi-Fi 下扫码发送。"}
                <button className="btn sm" onClick={() => change("qr")}>
                  扫码接收
                </button>
              </div>
            )}
            {list.map((a) => (
              <div
                key={a.path}
                className="fx-line"
                onPointerDown={dragFiles({ paths: paths.includes(a.path) ? paths : [a.path] })}
                onContextMenu={(e) => {
                  e.preventDefault();
                  view(a);
                }}
              >
                <input
                  aria-label={"选择 " + a.name}
                  type="checkbox"
                  checked={paths.includes(a.path)}
                  onChange={() =>
                    select({ paths: paths.includes(a.path) ? paths.filter((p) => p !== a.path) : [...paths, a.path] })
                  }
                />
                <button className="fx-main" onClick={() => view(a)}>
                  <Icon name={ICON[kindOf(a.name)]} />
                  <span>
                    {a.name}
                    <small>
                      {a.from} · {ago(a.at)} {a.size ? fsize(a.size) : ""}
                    </small>
                  </span>
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {tab === "send" && (
        <div className="fx-scroll">
          {paths.map((path) => (
            <div key={path} className="fx-line" onPointerDown={dragFiles({ paths: [path] })}>
              <button
                className="fx-main"
                onClick={() =>
                  view(assets.find((a) => a.path === path) || { path, name: leaf(path), size: 0, at: Date.now(), from: "本机" })
                }
              >
                <Icon name={ICON[kindOf(path)]} />
                <span>
                  {leaf(path)}
                  <small>预览与文件详情</small>
                </span>
              </button>
            </div>
          ))}
        </div>
      )}
      {tab !== "qr" && tab !== "history" && (
        <footer>
          {count > 0 ? (
            <>
              <div className="fx-tools">
                <b>已选 {count} 项</b>
                <span className="sp" />
                <button className="btn sm" onClick={() => send(["desktop"])}>
                  下载
                </button>
                <button className="btn sm pri" onClick={() => send(["draft"])}>
                  加入对话
                </button>
              </div>
              <div className="fx-tools fx-targets">
                <small>发送到</small>
                {devices
                  .filter((d) => !(payload && "phone" in payload && d.id === payload.phone))
                  .map((d) => (
                    <button
                      key={d.id}
                      className="btn sm"
                      data-file-target={d.id}
                      aria-pressed={targets.includes(d.id)}
                      onClick={() => target(targets.includes(d.id) ? targets.filter((t) => t !== d.id) : [...targets, d.id])}
                    >
                      {d.name}
                    </button>
                  ))}
                {paths.length > 0 && (
                  <button className="btn sm gh" onClick={() => choose("qr")}>
                    扫码取走
                  </button>
                )}
                {!!targets.length && (
                  <button className="btn sm pri" onClick={() => send(targets)}>
                    发送到 {targets.length} 台
                  </button>
                )}
              </div>
            </>
          ) : (
            <small>拖到对话或设备，也可以多选后发送</small>
          )}
        </footer>
      )}
      {preview && (
        <div className="fx-preview">
          <button className="btn sm" onClick={() => view(undefined)}>
            返回
          </button>
          <LocalPreview key={preview.path} asset={preview} />
          <strong>{preview.name}</strong>
          <div>
            {preview.from} {preview.size > 0 && " · " + fsize(preview.size)}
          </div>
          <small>{preview.path}</small>
          <div className="fx-tools">
            <button className="btn sm" onClick={() => reveal(preview.path)}>
              打开位置
            </button>
            <button className="btn sm" onClick={() => writeText(preview.path).then(() => ctx.toast("路径已复制"))}>
              复制路径
            </button>
            <button
              className="btn sm"
              onClick={() => {
                const next = stars.some((a) => a.path === preview.path)
                  ? stars.filter((a) => a.path !== preview.path)
                  : [preview, ...stars];
                star(next);
                localStorage.setItem("loop.file.stars", JSON.stringify(next));
              }}
            >
              {stars.some((a) => a.path === preview.path) ? "取消收藏" : "收藏"}
            </button>
          </div>
          <div className="fx-tools">
            <button
              className="btn sm"
              onClick={() => {
                select({ paths: [preview.path] });
                target([]);
                view(undefined);
                choose("send");
              }}
            >
              发送到设备
            </button>
            <button
              className="btn sm pri"
              onClick={() => {
                attachFiles(ctx, draft, [preview.path]);
                if (!visibleDraft()) ctx.go({ page: "chat" });
                onClose();
              }}
            >
              加入对话
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
