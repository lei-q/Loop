import { useEffect, useState, useSyncExternalStore } from "react";
import { convertFileSrc, invoke as native } from "@tauri-apps/api/core";
import { invoke } from "../loop/transport";
import { MediaTile } from "../loop/ui/MediaTile";
import type { MCtx } from "./MobileApp";

type Job = { digest?: string; verified?: boolean; id: string; name: string; size: number; done: number; status: string; outgoing: boolean };
type Share = { id: string; name: string; size: number };
type Upload = {
  token: string;
  owner: string;
  name: string;
  size: number;
  done: number;
  draft?: string;
  assetId?: string;
  remote?: string;
  error?: string;
  shared?: string;
  library?: boolean;
  album?: boolean;
  retryAt?: number;
  attempts?: number;
};
const call = <T,>(op: string, data: Record<string, unknown> = {}) => invoke<T>("loop_exchange_mobile", { op, data });
const disk = <T,>(op: string, data: Record<string, unknown> = {}) => native<T>("mobile_files", { op, data });
const CHUNK = 262144;
let items: Upload[] = [];
let owner = "";
let jobs: Job[] = [];
let shares: Share[] = [];
const subs = new Set<() => void>();
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
};
const notify = () => subs.forEach((fn) => fn());
const key = () => "loop.transfers." + owner;
export const useQueue = () => useSyncExternalStore(subscribe, () => items);
function update(next: Upload[], persist = true) {
  items = next;
  if (persist) localStorage.setItem(key(), JSON.stringify(next));
  notify();
}
function patch(token: string, value: Partial<Upload>, persist = true) {
  update(
    items.map((x) => (x.token === token ? { ...x, ...value } : x)),
    persist,
  );
}
function blob(token: string, action: "get" | "put" | "delete", file?: File) {
  return new Promise<Blob | undefined>((resolve, reject) => {
    const req = indexedDB.open("loop-media", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("blobs");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("blobs", action === "get" ? "readonly" : "readwrite");
      const store = tx.objectStore("blobs");
      const task = action === "put" ? store.put(file, token) : action === "delete" ? store.delete(token) : store.get(token);
      tx.oncomplete = () => {
        db.close();
        resolve(action === "get" ? task.result : undefined);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
export async function enqueue(ctx: MCtx, files: File[], draft?: string, album = false) {
  for (const file of files) {
    const token = crypto.randomUUID();
    try {
      if (!owner || ctx.selfId !== owner || file.size > 8 * 1024 ** 3) throw Error();
      await blob(token, "put", file);
      if (ctx.selfId !== owner) {
        await blob(token, "delete");
        return;
      }
      update([...items, { token, owner, name: file.name, size: file.size, done: 0, draft, album }]);
    } catch {
      ctx.toast("无法暂存文件，请检查剩余空间和文件大小", true);
    }
  }
}
export function removeUpload(x: Upload, cancel: boolean) {
  if (x.owner !== owner) return;
  update(items.filter((y) => y.token !== x.token));
  if (!x.assetId && cancel) {
    if (x.library && x.shared) void disk("discard", { id: x.shared, library: true }).catch(() => {});
    if (x.remote) {
      const storage = key() + ".cancel";
      const ids: string[] = JSON.parse(localStorage.getItem(storage) || "[]");
      localStorage.setItem(storage, JSON.stringify([...new Set([...ids, x.remote])]));
    }
    void blob(x.token, "delete");
  }
}
export function restoreUploads(sent: Upload[]) {
  update([...sent.filter((x) => x.owner === owner), ...items]);
}
async function thumbnail(file: Blob) {
  const url = URL.createObjectURL(file);
  try {
    const video = file.type.startsWith("video/");
    const source = video ? document.createElement("video") : new Image();
    const ready = new Promise<void>((ok, fail) => {
      source.addEventListener(video ? "loadeddata" : "load", () => ok(), { once: true });
      source.onerror = () => fail();
      setTimeout(fail, 10000);
    });
    if (source instanceof HTMLVideoElement) {
      source.preload = "auto";
      source.muted = true;
      source.playsInline = true;
    }
    source.src = url;
    await ready;
    const [w, h] =
      source instanceof HTMLVideoElement
        ? [source.videoWidth, source.videoHeight]
        : [source.naturalWidth, source.naturalHeight];
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 320 / Math.max(w, h));
    canvas.width = Math.max(1, w * scale);
    canvas.height = Math.max(1, h * scale);
    canvas.getContext("2d")!.drawImage(source, 0, 0, canvas.width, canvas.height);
    return {
      poster: canvas.toDataURL("image/jpeg", 0.78).split(",")[1],
      duration: source instanceof HTMLVideoElement ? Math.round((source.duration || 0) * 1000) : 0,
    };
  } catch {
    return { poster: "", duration: 0 };
  } finally {
    URL.revokeObjectURL(url);
  }
}
export function MobileThumbnail({ item }: { item: Upload | Job | Share }) {
  const token = "token" in item ? item.token : undefined;
  const id = "assetId" in item ? item.assetId : "outgoing" in item ? item.id : undefined;
  const local = "shared" in item ? item.shared : !("token" in item) && !("outgoing" in item) ? item.id : undefined;
  const load = async () => {
    if (id) return call<string>("thumbnail", { id });
    if (local) return convertFileSrc(await disk<string>("preview", { id: local, library: "library" in item && item.library }));
    const file = token ? await blob(token, "get") : undefined;
    if (!file) throw Error();
    const { poster } = await thumbnail(file);
    if (!poster) throw Error();
    return "data:image/jpeg;base64," + poster;
  };
  return (
    <MediaTile
      path={item.name}
      identity={owner + ":" + (id || token || local)}
      load={load}
      disabled={"status" in item && item.status === "cancelled"}
    />
  );
}

// Short-lived PhotoKit/MediaStore grant. Native identifiers stay on this phone.
type Photo = { key: string; name: string; video: boolean; duration: number; modified: number; size?: number };
type Grant = { owner: string; session: string; until: number; photos: Map<string, Photo>; published: number; busy: boolean };
let grant: Grant | null = null;
async function startLibrary(ctx: MCtx) {
  if (!owner || owner !== ctx.selfId || ctx.offline) return;
  const personal = owner;
  try {
    const photos = await disk<Photo[]>("library");
    if (!photos?.length || personal !== owner) return ctx.toast("没有可查看的照片，请检查相册权限", true);
    const session = crypto.randomUUID();
    await call("shareStart", { session });
    grant = {
      owner,
      session,
      until: Date.now() + 600000,
      published: 0,
      busy: false,
      photos: new Map(photos.slice(0, 100).map((p) => ["photo-" + crypto.randomUUID(), p])),
    };
    notify();
  } catch {
    ctx.toast("相册不可用，请使用共享相册选片", true);
  }
}
function stopLibrary() {
  const current = grant;
  grant = null;
  notify();
  if (current && current.owner === owner) void call("shareStop", { session: current.session }).catch(() => {});
}
async function pollLibrary(g: Grant) {
  if (g.busy) return;
  const valid = () => grant === g && g.owner === owner && Date.now() < g.until;
  const session = g.session;
  g.busy = true;
  try {
    const ids = await call<string[]>("shareRequests", { session });
    for (const id of ids) {
      const photo = g.photos.get(id);
      if (!photo || !valid() || items.some((x) => x.token === id)) continue;
      const shared = crypto.randomUUID().replace(/-/g, "");
      const file = await disk<Share>("stage", { key: photo.key, id: shared });
      if (!valid()) {
        await disk("discard", { id: shared, library: true });
        return;
      }
      const job = await call<Job>("shareAccept", { session, id, name: file.name, size: file.size }).catch(() => null);
      if (!job || !valid() || items.some((x) => x.token === id)) {
        await disk("discard", { id: shared, library: true });
        continue;
      }
      if (!items.some((x) => x.token === id))
        update([
          ...items,
          { owner, token: id, remote: job.id, shared, library: true, name: file.name, size: file.size, done: job.done },
        ]);
    }
    for (const [id, photo] of [...g.photos].slice(g.published, g.published + 6)) {
      if (!valid()) return;
      const cover = await disk<{ poster: string }>("cover", { key: photo.key }).catch(() => null);
      if (!valid()) return;
      await call("shareOffer", {
        session,
        id,
        name: photo.name,
        video: photo.video,
        modified: photo.modified,
        duration: photo.duration,
        size: photo.size,
        poster: cover?.poster || "",
      });
      g.published++;
      notify();
    }
  } catch {
    /* The next poll resumes while this grant is still valid. */
  } finally {
    g.busy = false;
  }
}
const rates = new Map<string,{at:number,done:number,bps:number}>();
function progressText(key:string,done:number,total:number) {
  const now=Date.now(), last=rates.get(key);
  if(!last || done<last.done) rates.set(key,{at:now,done,bps:0});
  else if(now-last.at>=500 && done!==last.done) {
    rates.set(key,{at:now,done,bps:(done-last.done)*1000/(now-last.at)});
  }
  const rate=rates.get(key)?.bps ?? 0;
  return rate>0 && done<total ? ' · '+(rate/1048576).toFixed(2)+' MB/s · 约 '+Math.ceil((total-done)/rate)+' 秒' : '';
}

// Fixed-size block manifest matches the desktop receiver, including resumed prefixes.
async function uploadDigest(x:Upload,file:Blob|null|undefined,present:()=>boolean) {
  const blocks=new Uint8Array(Math.ceil(x.size/CHUNK)*32);
  for(let at=0;at<x.size;at+=CHUNK) {
    if(!present()) throw Error("已取消");
    const buf=file?await file.slice(at,at+CHUNK).arrayBuffer():
      Uint8Array.from(atob(await disk<string>("read",{id:x.shared,offset:at,library:x.library})), c=>c.charCodeAt(0)).buffer;
    if(buf.byteLength!==Math.min(CHUNK,x.size-at)) throw Error("源文件已变化");
    blocks.set(new Uint8Array(await crypto.subtle.digest("SHA-256",buf)),at/CHUNK*32);
  }
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",blocks));
  return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
}
let active = false;
async function upload(x: Upload, alive: () => boolean) {
  const file = x.shared ? null : await blob(x.token, "get");
  if (!file && !x.shared) throw Error();
  const present = () => alive() && items.some((y) => y.token === x.token);
  if (!present()) return;
  const offer =
    file && x.album && !x.remote
      ? { ...(await thumbnail(file)), modified: Math.floor(((file as File).lastModified || Date.now()) / 1000) }
      : null;
  let row = await call<Job>(offer ? "offer" : "begin", { token: x.token, name: x.name, size: x.size, ...offer });
  if (!present()) {
    if (owner === x.owner && !items.some((y) => y.token === x.token)) await call("cancel", { id: row.id }).catch(() => {});
    return;
  }
  if (row.status === "cancelled") {
    removeUpload(x, false);
    if (x.library && x.shared) void disk("discard", { id: x.shared, library: true }).catch(() => {});
    void blob(x.token, "delete");
    return;
  }
  patch(x.token, { remote: row.id, done: row.done, error: undefined });
  if (row.status === "available") return;
  const digest = row.done<x.size ? await uploadDigest(x,file,present) : undefined;
  while (row.done < x.size) {
    if (!present()) return;
    let data: string;
    if (file) {
      const raw = new Uint8Array(await file.slice(row.done, row.done + CHUNK).arrayBuffer());
      let binary = "";
      for (let i = 0; i < raw.length; i += 0x8000) binary += String.fromCharCode(...raw.subarray(i, i + 0x8000));
      data = btoa(binary);
    } else data = await disk("read", { id: x.shared, offset: row.done, library: x.library });
    if (!present()) return;
    const before = row.done;
    row = await call<Job>("append", { id: row.id, offset: before, data, digest });
    if (row.done <= before) throw Error();
    if (!present()) return;
    patch(x.token, { done: row.done }, false);
  }
  if (row.status !== "done") throw Error();
  if (x.draft) patch(x.token, { assetId: row.id });
  else removeUpload(x, false);
  if (x.shared) await disk("discard", { id: x.shared, library: x.library });
  else await blob(x.token, "delete");
}
export function FileWorker({ ctx }: { ctx: MCtx }) {
  useEffect(() => {
    if (!ctx.selfId) return;
    if (owner !== ctx.selfId) {
      grant = null;
      owner = ctx.selfId;
      jobs = [];
      shares = [];
      update(JSON.parse(localStorage.getItem(key()) || "[]"), false);
    }
    let dead = false;
    let timer: ReturnType<typeof setTimeout>;
    let lastCheck = 0;
    const run = async () => {
      if (dead) return;
      try {
        if (grant && grant.until <= Date.now()) stopLibrary();
        if (grant && !ctx.offline) void pollLibrary(grant);
        if (Date.now() - lastCheck > 4500) {
          lastCheck = Date.now();
          const local = await disk<Share[]>("list").catch(() => []);
          if (dead) return;
          if (Array.isArray(local)) {
            if (local.length > shares.length) ctx.toast("收到系统分享，请到「文件」确认发送");
            shares = local;
            notify();
          }
          if (!ctx.offline) {
            const storage = key() + ".cancel";
            for (const id of JSON.parse(localStorage.getItem(storage) || "[]") as string[]) {
              if (dead) return;
              try {
                await call("cancel", { id });
                const rest: string[] = JSON.parse(localStorage.getItem(storage) || "[]");
                localStorage.setItem(storage, JSON.stringify(rest.filter((k) => k !== id)));
              } catch {
                /* retry after reconnect */
              }
            }
            const next = await call<Job[]>("list");
            if (dead) return;
            if (Array.isArray(next)) {
              jobs = next;
              notify();
            }
          }
        }
        const x = items.find(
          (x) =>
            !x.assetId &&
            (!x.error || (!!x.retryAt && Date.now() >= x.retryAt)) &&
            (!x.album || !x.remote || jobs.some((j) => j.id === x.remote && j.status !== "available")),
        );
        if (!active && !ctx.offline && x) {
          active = true;
          try {
            await upload(x, () => !dead && owner === x.owner);
          } catch (error) {
            const detail=String(error).match(/完整性校验失败|源文件已变化|文件超过 8 GB/)?.[0];
            const attempts = (x.attempts || 0) + 1;
            if (!dead)
              patch(x.token, {
                attempts,
                error: detail || (attempts <= 4 ? "等待重试" : "传输中断"),
                retryAt: attempts <= 4 ? Date.now() + 2000 * 2 ** attempts : undefined,
              });
          } finally {
            active = false;
          }
        }
      } catch {
        /* Recheck after a transport reconnect. */
      }
      if (!dead) timer = setTimeout(run, 700);
    };
    void run();
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [ctx.offline, ctx.selfId]);
  return null;
}
export function MobileFiles({ ctx }: { ctx: MCtx }) {
  const queue = useQueue();
  const status = useSyncExternalStore(subscribe, () => (grant ? grant.published + " / " + grant.photos.size : ""));
  const [authorizing, setAuthorizing] = useState(false);
  const list = useSyncExternalStore(subscribe, () => jobs);
  const local = useSyncExternalStore(subscribe, () => shares);
  const [receiving, set] = useState("");
  const [progress, count] = useState(0);
  const receive = async (j: Job) => {
    set(j.id);
    try {
      const saved = "loop.saved." + j.id;
      if (localStorage.getItem(saved)) {
        await call("ack", { id: j.id, digest: j.digest || undefined });
        localStorage.removeItem(saved);
        ctx.toast("已确认接收");
        return;
      }
      let offset = await disk<number>("offset", { id: j.id });
      count(offset);
      while (offset < j.size) {
        const data = await call<string>("read", { id: j.id, offset });
        const next = await disk<number>("append", { id: j.id, offset, data });
        if (next <= offset) throw Error();
        count(next);
        offset = next;
      }
      const location = await disk<string>("save", { id: j.id, name: j.name, size: j.size, digest: j.digest });
      localStorage.setItem(saved, "1");
      await call("ack", { id: j.id, digest: j.digest || undefined });
      localStorage.removeItem(saved);
      jobs = jobs.map((x) => (x.id === j.id ? { ...x, status: "done" } : x));
      notify();
      ctx.toast(location ? "已保存到" + location : "已保存到本机");
    } catch (error) {
      ctx.toast(String(error).includes("校验失败")?"校验失败，请重新接收":"接收中断，可点继续接收", true);
    } finally {
      set("");
    }
  };
  return (
    <div className="m-page m-files">
      <h3 className="m-h">文件</h3>
      <div className="m-card">
        <div className="m-title">在电脑上浏览相册</div>
        <p className="dim">仅向已配对的电脑共享最近 100 项的缩略图，电脑选中后可取原件。10 分钟后自动结束，请保持应用打开。</p>
        {status ? (
          <button className="m-btn" onClick={stopLibrary}>
            停止共享 · {status}
          </button>
        ) : (
          <button
            className="m-btn"
            disabled={ctx.offline || authorizing}
            onClick={async () => {
              setAuthorizing(true);
              try {
                await startLibrary(ctx);
              } finally {
                setAuthorizing(false);
              }
            }}
          >
            允许浏览 10 分钟
          </button>
        )}
      </div>
      <label className="m-btn pri">
        发送到 Loop
        <input
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = "";
            void enqueue(ctx, files);
          }}
        />
      </label>
      <label className="m-btn">
        共享相册选片
        <input
          type="file"
          multiple
          accept="image/*,video/*"
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = "";
            void enqueue(ctx, files, undefined, true);
          }}
        />
      </label>
      <p className="dim">共享选片会先发送缩略图，电脑选中后再传原件。可随时取消尚未传完的项目。</p>
      <p className="dim">电脑离线时暂存。恢复连接后，请保持此应用打开。</p>
      {local
        .filter((f) => !queue.some((x) => x.shared === f.id))
        .map((f) => (
          <div className="m-card" key={f.id}>
            <div className="m-receipt">
              <MobileThumbnail item={f} />
              <div>来自系统分享 · {f.name}</div>
            </div>
            <div className="m-acts">
              <button
                className="m-btn"
                onClick={() =>
                  update([...items, { token: crypto.randomUUID(), shared: f.id, owner, name: f.name, size: f.size, done: 0 }])
                }
              >
                发送到 Loop
              </button>
              <button
                className="m-link"
                onClick={() =>
                  disk("discard", { id: f.id }).then(() => {
                    shares = shares.filter((x) => x !== f);
                    notify();
                  })
                }
              >
                移除
              </button>
            </div>
          </div>
        ))}
      {queue
        .filter((x) => !x.assetId)
        .map((x) => (
          <div key={x.token} className="m-card">
            <div className="m-receipt">
              <MobileThumbnail item={x} />
              <div>
                {x.name} · {x.error || (ctx.offline ? "等待联网" : x.album && x.remote && !x.done ? "已共享选片" : "发送中")}
              </div>
            </div>
            {!x.error && progressText(x.token,x.done,x.size)}
            <progress value={x.done} max={x.size || 1} />
            {x.error && (
              <button className="m-link" onClick={() => patch(x.token, { error: undefined, attempts: 0 })}>
                继续发送
              </button>
            )}
            <button className="m-link" onClick={() => removeUpload(x, true)}>
              取消
            </button>
          </div>
        ))}
      {list
        .filter((j) => j.outgoing || j.status === "done")
        .map((j) => (
          <div className="m-card" key={j.id}>
            <div className="m-receipt">
              <MobileThumbnail item={j} />
              <div>
                {j.name}
                <div className="m-note">
                  {j.outgoing ? "来自电脑" : "已发到 Loop"}{j.verified && " · 已校验"} · {(j.size / 1048576).toFixed(1)} MB
                </div>
              </div>
            </div>
            {j.status === "cancelled" ? (
              "已取消"
            ) : j.outgoing && j.status !== "done" ? (
              receiving === j.id ? (
                <><progress value={progress} max={j.size || 1} />{progressText(j.id,progress,j.size)}</>
              ) : (
                <button className="m-btn" disabled={ctx.offline || !!receiving} onClick={() => receive(j)}>
                  {j.done ? "继续接收" : "保存到本机"}
                </button>
              )
            ) : j.outgoing ? (
              "已接收"
            ) : null}
          </div>
        ))}
    </div>
  );
}
