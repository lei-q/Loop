import { useSyncExternalStore } from "react";
import type { CanvasKind, CanvasModel, CanvasRequest, SpaceProps } from "../sdk";

export type Bridge = NonNullable<SpaceProps["aigc"]>;
export type Point = { x: number; y: number };
export type View = Point & { k: number };
export type Card = Point & {
  id: string;
  kind: CanvasKind;
  name: string;
  w: number;
  h: number;
  request?: CanvasRequest;
  refs: string[];
  job?: string;
  error?: string;
  ready?: boolean;
  group?: string;
  refGroups?: string[][];
  source?: string;
  note?: string;
};
type Board = { items: Card[]; view: View };
export type ProjectMeta = { id: string; name: string; createdAt: number; updatedAt: number };
export type Snapshot = { id: string; name: string; at: number; items: Card[]; view: View };
export const types = { image: "图片", video: "视频", audio: "音频" };
export const clamp = (k: number) => Math.min(6, Math.max(0.001, k));
export function bounds(cards: Card[]) {
  const x = Math.min(...cards.map((c) => c.x));
  const y = Math.min(...cards.map((c) => c.y));
  return {
    x,
    y,
    w: Math.max(...cards.map((c) => c.x + c.w)) - x,
    h: Math.max(...cards.map((c) => c.y + c.h)) - y,
  };
}
export function fit(cards: Card[], width: number, height: number): View {
  if (!cards.length) return { x: 0, y: 0, k: 1 };
  const b = bounds(cards);
  const k = clamp(Math.min(1, Math.max(100, width - 160) / b.w, Math.max(80, height - 250) / b.h));
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 + 14 / k, k };
}

let board: Board = { items: [], view: { x: 0, y: 0, k: 1 } };
let projectId = localStorage.getItem("loop-aigc-project") || "default";
let projectName = "我的画布";
let db: IDBDatabase;
let loading: Promise<void> | undefined;
let issue = "";
let writes = 0;
let revision = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
function notify() {
  revision++;
  listeners.forEach((fn) => fn());
}
export function useBoard() {
  useSyncExternalStore(subscribe, () => revision);
  return { ...board, issue, writes, undo: past.length, redo: future.length, projectId, projectName };
}
const projectKey = () => "loop-aigc-projects";
const snapshotKey = (id: string) => "loop-aigc-snapshots-" + id;
function readProjects(): ProjectMeta[] {
  try {
    const list = JSON.parse(localStorage.getItem(projectKey()) || "[]");
    if (Array.isArray(list) && list.length) return list;
  } catch {}
  return [{ id: "default", name: "我的画布", createdAt: Date.now(), updatedAt: Date.now() }];
}
function writeProjects(list: ProjectMeta[]) { localStorage.setItem(projectKey(), JSON.stringify(list)); }
export function projectList() { return readProjects(); }
export function snapshotList(id = projectId): Snapshot[] {
  try {
    const list = JSON.parse(localStorage.getItem(snapshotKey(id)) || "[]");
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
function stateKey(id = projectId) { return "canvas:" + id; }
export async function switchProject(id: string) {
  if (id === projectId) return;
  if (db) save();
  if (!db) return;
  const read = db.transaction("state").objectStore("state").get(stateKey(id));
  const next = await new Promise<Board | undefined>((resolve, reject) => {
    read.onsuccess = () => resolve(read.result);
    read.onerror = () => reject(read.error);
  });
  const meta = readProjects().find(p => p.id === id);
  projectId = id;
  projectName = meta?.name || "未命名项目";
  localStorage.setItem("loop-aigc-project", id);
  board = next || { items: [], view: { x: 0, y: 0, k: 1 } };
  past.length = 0; future.length = 0; notify();
}
export async function createProject(name: string) {
  const now = Date.now();
  const id = crypto.randomUUID();
  const list = [...readProjects(), { id, name: name.trim() || "未命名项目", createdAt: now, updatedAt: now }];
  writeProjects(list);
  await switchProject(id);
  return id;
}
export function renameProject(name: string) {
  const list = readProjects().map(p => p.id === projectId ? { ...p, name: name.trim() || p.name, updatedAt: Date.now() } : p);
  writeProjects(list); projectName = list.find(p => p.id === projectId)?.name || projectName; notify();
}
export function createSnapshot(name: string) {
  const snapshot: Snapshot = { id: crypto.randomUUID(), name: name.trim() || "未命名快照", at: Date.now(), items: board.items, view: board.view };
  localStorage.setItem(snapshotKey(projectId), JSON.stringify([snapshot, ...snapshotList()].slice(0, 30)));
  notify(); return snapshot;
}
export async function restoreSnapshot(snapshot: Snapshot, asNew = true) {
  if (asNew) await createProject(snapshot.name + " · 恢复");
  board = { items: snapshot.items, view: snapshot.view };
  save(); notify();
}
function base64(bytes: Uint8Array) {
  let text = "";
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(text);
}
export async function exportContext() {
  const files: { id: string; name: string; type: string; size: number; data: string }[] = [];
  const missing: string[] = [];
  for (const card of board.items) {
    try {
      const blob = await file(card.id);
      files.push({ id: card.id, name: card.name, type: blob.type, size: blob.size, data: "data:" + (blob.type || "application/octet-stream") + ";base64," + base64(new Uint8Array(await blob.arrayBuffer())) });
    } catch { missing.push(card.id); }
  }
  const payload = { version: 2, project: { id: projectId, name: projectName }, canvas: board, exportedAt: new Date().toISOString(),
    provenance: board.items.map(c => ({ id: c.id, name: c.name, kind: c.kind, request: c.request, refs: c.refs, source: c.source })), files, missing };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  a.download = projectName.replace(/[\\/:*?"<>|\n\r]/g, "_") + "-上下文.json";
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export async function importContextFile(input: File) {
  const payload = JSON.parse(await input.text()) as { version?: number; project?: { name?: string }; canvas?: Board; files?: { id: string; data: string }[] };
  if (payload.version !== 2 || !payload.canvas?.items || !Array.isArray(payload.files)) throw Error("不是有效的 AIGC 上下文文件");
  await createProject((payload.project?.name || "导入项目") + " · 导入");
  board = { items: payload.canvas.items, view: payload.canvas.view || { x: 0, y: 0, k: 1 } };
  await Promise.all(payload.files.map(async entry => {
    const blob = await fetch(entry.data).then(response => response.blob());
    unsaved.set(entry.id, blob);
  }));
  save(); notify();
  return projectId;
}
const past: Card[][] = [],
  future: Card[][] = [];
const running = new Set<string>();
const unsaved = new Map<string, Blob>();
const obsolete = new Set<string>();
let modelCache: { bridge: Bridge; promise: Promise<CanvasModel[]> } | undefined;

export function getModels(bridge: Bridge) {
  if (modelCache?.bridge === bridge) return modelCache.promise;
  const promise = bridge.models().catch((error) => {
    if (modelCache?.promise === promise) modelCache = undefined;
    throw error;
  });
  modelCache = { bridge, promise };
  return promise;
}

export function primeModels(bridge: Bridge) {
  void getModels(bridge).catch(() => undefined);
}

export function clearModels(bridge: Bridge) {
  if (modelCache?.bridge === bridge) modelCache = undefined;
}

function guardSave(event: BeforeUnloadEvent) {
  if (!writes && !issue) return;
  event.preventDefault();
  event.returnValue = true;
}

// Board metadata and new bytes commit together. A layout change never rewrites media.
function save(blobId?: string, blob?: Blob) {
  if (blobId && blob) unsaved.set(blobId, blob);
  const files = [...unsaved];
  const removed = [...obsolete];
  try {
    const tx = db.transaction(["state", "files"], "readwrite");
    tx.objectStore("state").put(board, stateKey());
    for (const [id, data] of files) tx.objectStore("files").put(data, id);
    for (const id of removed) tx.objectStore("files").delete(id);
    writes++;
    tx.oncomplete = () => {
      writes--;
      for (const [id] of files) unsaved.delete(id);
      for (const id of removed) obsolete.delete(id);
      issue = "";
      notify();
    };
    tx.onabort = () => {
      writes--;
      issue = "保存失败，请检查本机空间，暂勿关闭窗口";
      notify();
    };
    tx.commit?.();
  } catch {
    issue = "本机存储不可用，暂勿关闭窗口";
  }
  notify();
}
export function persist() {
  save();
}
export function load(bridge: Bridge) {
  if (loading) return loading;
  projectName = readProjects().find(p => p.id === projectId)?.name || "我的画布";
  loading = new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("loop-aigc" + (bridge.demo ? "-demo" : ""), 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("state");
      open.result.createObjectStore("files");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      db = open.result;
      const tx = db.transaction(["state", "files"], "readwrite");
      const read = tx.objectStore("state").get(stateKey());
      let legacy: IDBRequest<Board | undefined> | undefined;
      read.onsuccess = () => {
        if (read.result) board = read.result;
        else {
          legacy = tx.objectStore("state").get("canvas");
          legacy.onsuccess = () => { if (legacy?.result) board = legacy.result; };
        }
        // Removed cards only stay recoverable through the current session's undo stack.
        const keep = new Set(board.items.map((c) => c.id));
        const files = tx.objectStore("files");
        const keys = files.getAllKeys();
        keys.onsuccess = () =>
          keys.result.forEach((id) => {
            if (!keep.has(String(id))) files.delete(id);
          });
      };
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        window.addEventListener("beforeunload", guardSave);
        for (const card of board.items) {
          if (card.ready || card.error) continue;
          if (card.job) void run(bridge, card);
          else card.error = "上次生成中断，请核对用量后再决定是否重新生成";
        }
        notify();
        resolve();
      };
    };
  }).catch((e) => {
    loading = undefined;
    throw e;
  });
  return loading;
}
export async function file(id: string): Promise<Blob> {
  const data = unsaved.get(id);
  if (data) return data;
  return new Promise((resolve, reject) => {
    const read = db.transaction("files").objectStore("files").get(id);
    read.onsuccess = () => (read.result ? resolve(read.result) : reject(Error("找不到本机素材")));
    read.onerror = () => reject(read.error);
  });
}

let wheelTimer: number | undefined;
export function setView(view: View, wheel = false) {
  clearTimeout(wheelTimer);
  board = { ...board, view };
  if (wheel) {
    notify();
    wheelTimer = window.setTimeout(save, 130);
  } else save();
}
export function edit(items: Card[], view = board.view) {
  past.push(board.items);
  const expired = [...future.splice(0), ...(past.length > 40 ? [past.shift()!] : [])];
  board = { items, view };
  if (expired.length) {
    const keep = new Set([...past, items].flatMap((row) => row.map((c) => c.id)));
    for (const row of expired) for (const c of row) if (c.ready && !keep.has(c.id)) obsolete.add(c.id);
  }
  save();
}
export function history(redo: boolean) {
  const items = (redo ? future : past).pop();
  if (!items) return;
  (redo ? past : future).push(board.items);
  board = { ...board, items };
  save();
}

// Status updates belong to the task, independent of layout history. Undoing a
// move while a request completes must never discard or re-submit a paid job.
function update(id: string, changes: Partial<Card>, blob?: Blob) {
  const patch = (row: Card[]) => row.map((c) => (c.id === id ? { ...c, ...changes } : c));
  board = { ...board, items: patch(board.items) };
  for (const stack of [past, future])
    stack.forEach((row, i) => {
      stack[i] = patch(row);
    });
  save(id, blob);
}

export function place(cards: Card[], at: Point, after: Card[] = [], obstacles = board.items) {
  const anchor = after.length ? bounds(after) : undefined;
  const cols = Math.ceil(Math.sqrt(cards.length));
  const dx = Math.max(...cards.map((c) => c.w)) + 48;
  const dy = Math.max(...cards.map((c) => c.h)) + 56;
  const x = anchor ? anchor.x + anchor.w + 100 : at.x - (cols * dx - 48) / 2;
  const y = anchor ? anchor.y : at.y - (Math.ceil(cards.length / cols) * dy - 56) / 2;
  const placed = cards.map((c, i) => ({ ...c, x: x + (i % cols) * dx, y: y + Math.floor(i / cols) * dy }));
  const frame = bounds(placed);
  // Prefer the requested spot. Pack batches into the closest free row, with
  // variants remaining in a column next to their source.
  const free = (px: number, py: number) =>
    !obstacles.some(
      (c) => c.x < px + frame.w + 25 && c.x + c.w + 25 > px && c.y < py + frame.h + 42 && c.y + c.h + 42 > py,
    );
  if (!free(x, y)) {
    const stepX = frame.w + 48,
      stepY = frame.h + 56;
    search: for (let r = 1; ; r++) {
      const ring: Point[] = [];
      if (anchor) ring.push({ x, y: y + r * stepY }, { x, y: y - r * stepY });
      else
        for (let i = 0; i <= r; i++) {
          for (const sign of i ? [1, -1] : [1]) {
            ring.push(
              { x: x + r * stepX, y: y + sign * i * stepY },
              { x: x - r * stepX, y: y + sign * i * stepY },
            );
            if (i < r)
              ring.push(
                { x: x + sign * i * stepX, y: y + r * stepY },
                { x: x + sign * i * stepX, y: y - r * stepY },
              );
          }
        }
      for (const p of ring) {
        if (!free(p.x, p.y)) continue;
        Object.assign(frame, p);
        break search;
      }
    }
  }
  return placed.map((c) => ({ ...c, x: c.x + frame.x - x, y: c.y + frame.y - y }));
}

function kindOf(f: File): CanvasKind {
  if (/\.(png|jpe?g|gif|webp|avif|bmp|heic|heif)$/i.test(f.name)) return "image";
  if (/\.(mp4|mov|webm|mkv|3gp|m4v)$/i.test(f.name)) return "video";
  if (/\.(mp3|wav|aac|ogg|m4a|opus|flac)$/i.test(f.name)) return "audio";
  const type = f.type.split("/")[0];
  if (type === "audio" || type === "video" || (type === "image" && f.type !== "image/svg+xml")) return type;
  throw Error("仅支持图片、视频和音频");
}

async function size(f: File, kind: CanvasKind) {
  if (kind === "audio") return { w: 314, h: 128 };
  let ratio = 16 / 9;
  if (kind === "image") {
    const url = URL.createObjectURL(f);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      ratio = img.naturalWidth / img.naturalHeight;
    } finally {
      URL.revokeObjectURL(url);
    }
  } else {
    const video = document.createElement("video");
    video.preload = "metadata";
    const url = URL.createObjectURL(f);
    try {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        video.onloadedmetadata = video.onerror = () => {
          clearTimeout(timer);
          resolve();
        };
        video.src = url;
      });
      if (video.videoWidth && video.videoHeight) ratio = video.videoWidth / video.videoHeight;
    } finally {
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    }
  }
  return dimensions(ratio);
}
function dimensions(ratio: number) {
  return { w: Math.max(148, Math.min(328, 344 * ratio)), h: Math.max(108, Math.min(344, 328 / ratio)) };
}

export async function importMedia(inputs: Promise<File>[], at: Point, viewport: Point) {
  // Do not decode an entire folder of originals at the same time.
  const pending = inputs.map((p) => p.catch(() => null));
  const results = [];
  for (let i = 0; i < inputs.length; i += 4) {
    results.push(
      ...(await Promise.allSettled(
        pending.slice(i, i + 4).map(async (input) => {
          const f = await input;
          if (!f) throw Error("文件不可用");
          const kind = kindOf(f);
          if (!f.size) throw Error("文件为空");
          const card: Card = {
            id: crypto.randomUUID(),
            kind,
            name: f.name,
            ready: true,
            refs: [],
            x: 0,
            y: 0,
            ...(await size(f, kind)),
          };
          return { f, card };
        }),
      )),
    );
  }
  const added = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  if (added.length) {
    for (const { card, f } of added) unsaved.set(card.id, f);
    const placed = place(
      added.map((a) => a.card),
      at,
    );
    const b = bounds(placed);
    const { x, y, k } = board.view;
    const visible =
      (Math.abs(b.x + b.w / 2 - x) + b.w / 2) * k < viewport.x / 2 - 60 &&
      (Math.abs(b.y + b.h / 2 - y) + b.h / 2) * k < viewport.y / 2 - 100;
    edit([...board.items, ...placed], visible ? board.view : fit(placed, viewport.x, viewport.y));
  }
  return { ids: added.map((a) => a.card.id), failed: results.length - added.length };
}

export async function addDerived(blob: Blob, name: string, kind: CanvasKind, at: Point, refs: Card[] = []) {
  const input = new File([blob], name, { type: blob.type });
  const card: Card = {
    id: crypto.randomUUID(),
    kind,
    name,
    ready: true,
    refs: refs.map((c) => c.id),
    source: refs[0]?.id,
    x: 0,
    y: 0,
    ...(await size(input, kind)),
  };
  unsaved.set(card.id, input);
  const placed = place([card], at, refs);
  edit([...board.items, ...placed]);
  return card.id;
}

// References are prepared locally. Videos contribute their first frame. A
// group is rendered as one collage so the group occupies one upstream slot.
async function videoFrame(blob: Blob) {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.preload = "auto";
  video.muted = true;
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(Error("无法读取视频参考"));
    });
    if (video.duration && Number.isFinite(video.duration)) {
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
        video.currentTime = Math.min(0.1, video.duration / 2);
      });
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth || 1024;
    canvas.height = video.videoHeight || 1024;
    canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
    video.remove();
  }
}

async function referenceCanvas(id: string, req: CanvasRequest) {
  const card = board.items.find((item) => item.id === id);
  if (!card || card.kind === "audio") return undefined;
  const blob = await file(id);
  if (card.kind === "video") return videoFrame(blob);
  const src = await createImageBitmap(blob);
  const [a, b] = req.ratio.split(":").map(Number);
  const ratio = req.kind === "video" ? a / b : src.width / src.height;
  const w = Math.min(src.width, src.height * ratio);
  const h = w / ratio;
  const scale = Math.min(1, 1536 / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext("2d")!.drawImage(src, (src.width - w) / 2, (src.height - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
  src.close();
  return canvas;
}

function collage(sources: HTMLCanvasElement[]) {
  const cols = Math.ceil(Math.sqrt(sources.length));
  const rows = Math.ceil(sources.length / cols);
  const width = 1536;
  const height = Math.round((width * rows) / cols);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#20201d";
  ctx.fillRect(0, 0, width, height);
  sources.forEach((source, index) => {
    const cellW = width / cols;
    const cellH = height / rows;
    const cellX = (index % cols) * cellW;
    const cellY = Math.floor(index / cols) * cellH;
    const scale = Math.min(cellW / source.width, cellH / source.height);
    const w = source.width * scale;
    const h = source.height * scale;
    ctx.drawImage(source, cellX + (cellW - w) / 2, cellY + (cellH - h) / 2, w, h);
  });
  return canvas;
}

function encode(canvas: HTMLCanvasElement) {
  for (const edge of [1536, 1024, 768, 512]) {
    const scale = Math.min(1, edge / Math.max(canvas.width, canvas.height));
    const output = document.createElement("canvas");
    output.width = Math.max(1, Math.round(canvas.width * scale));
    output.height = Math.max(1, Math.round(canvas.height * scale));
    output.getContext("2d")!.drawImage(canvas, 0, 0, output.width, output.height);
    const encoded = output.toDataURL("image/jpeg", 0.86).split(",")[1];
    if (encoded.length <= 170000) return encoded;
  }
  throw Error("参考图过大，未提交");
}

function groupsFor(card: Card) {
  const source = card.refGroups?.length ? card.refGroups : card.refs.map((id) => [id]);
  return source.map((group) => group.filter((id) => card.refs.includes(id))).filter((group) => group.length);
}

async function references(card: Card, req: CanvasRequest) {
  if (req.kind === "audio") return [];
  const images: string[] = [];
  for (const group of groupsFor(card)) {
    const sources = (await Promise.all(group.map((id) => referenceCanvas(id, req)))).filter(
      (source): source is HTMLCanvasElement => !!source,
    );
    if (!sources.length) continue;
    images.push(encode(sources.length === 1 ? sources[0] : collage(sources)));
  }
  return images;
}

export function generate(
  bridge: Bridge,
  request: CanvasRequest,
  refs: Card[],
  viewport: Point,
  origin?: Point,
  refGroups?: string[][],
) {
  const [a, b] = request.ratio.split(":").map(Number);
  const shape = request.kind === "audio" ? { w: 314, h: 128 } : dimensions(a / b);
  const card = place(
    [
      {
        ...shape,
        id: crypto.randomUUID(),
        x: 0,
        y: 0,
        request,
        kind: request.kind,
        name: request.prompt,
        refs: refs.map((c) => c.id),
        refGroups,
      },
    ],
    origin ?? board.view,
    refs,
  )[0];
  // Adding a task is not a reversible layout edit. Retain it through undo/redo.
  for (const stack of [past, future])
    stack.forEach((row, i) => {
      stack[i] = [...row, card];
    });
  board = {
    items: [...board.items, card],
    view: origin ? board.view : fit([...refs, card], viewport.x, viewport.y),
  };
  save();
  void run(bridge, card);
  return card.id;
}

export async function run(bridge: Bridge, card: Card) {
  if (running.has(card.id) || !card.request || card.ready) return;
  running.add(card.id);
  try {
    if (card.error) update(card.id, { error: undefined });
    let output = card.job;
    if (!output) {
      const images = await references(card, card.request);
      const result = await bridge.generate(card.request, images);
      if (typeof result !== "string") return finish(card, result);
      output = result;
      update(card.id, { job: output });
    }
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, bridge.demo ? 100 : 4000));
      const video = await bridge.video(output);
      if (video) return finish(card, video);
    }
  } catch (e) {
    update(card.id, { error: String(e instanceof Error ? e.message : e) || "生成未完成" });
  } finally {
    running.delete(card.id);
  }
}
function finish(card: Card, blob: Blob) {
  if (!blob.size) throw Error("未收到有效文件");
  const ext = blob.type.split("/")[1].replace("mpeg", "mp3");
  update(
    card.id,
    { ready: true, name: card.name.slice(0, 48).replace(/[\\/:*?"<>|\n\r]/g, "_") + "." + ext },
    blob,
  );
}
