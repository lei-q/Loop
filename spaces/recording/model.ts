export type Picture = "desktop" | "phone" | "camera" | `camera:${string}` | `phone:${string}`;
export type Sound = "system" | "mic" | "mobile";
export type Source = Picture | Sound;
export const sounds: Sound[] = ["system", "mic", "mobile"];
export function isPicture(key: Source): key is Picture {
  return key !== "system" && key !== "mobile" && key !== "mic";
}
export function pictures(sources: Source[]) {
  const rank = (key: Picture) => (key === "desktop" ? 0 : 1);
  return sources.filter(isPicture).sort((a, b) => rank(a) - rank(b));
}
export type Titles = Partial<Record<Source, string>>;
export function titleOf(key: Source, names: Titles) {
  return names[key] || labels[key] || (key.startsWith("camera") ? "手机摄像头" : "手机投屏");
}
export const labels: Record<Source, string> = {
  desktop: "电脑屏幕",
  phone: "手机投屏",
  camera: "手机摄像头",
  system: "系统声音",
  mic: "电脑麦克风",
  mobile: "手机麦克风",
};
export type Point = { x: number; y: number };
export type Rect = Point & { w: number; h: number };
export type Tool = "画笔" | "箭头" | "方框" | "文字" | "激光笔" | "放大镜";
export type Ink = { tool: Tool; color: string; text?: string; points: (Point & { at: number })[]; until?: number };
export type Shape = "原比例" | "圆角" | "圆形" | "方形" | "竖屏" | "横屏";
export type PhoneFrame = "石墨黑" | "原色钛" | "雾银";
export type View = {
  phoneFrame?: PhoneFrame;
  shape: Shape;
  scale: number;
  size?: number;
  // Main and inset placement are independent when a source changes roles.
  mainPos?: Point;
  freeSize?: number;
  manual?: boolean;
  automatic?: number;
  pos?: Point;
  mirror: boolean;
  turn: number;
};
export type Layout = {
  pip: Picture[];
  main?: Picture;
  views?: Partial<Record<Picture, View>>;
};
export type Cut = Layout & { at: number };
export type Mix = Layout & {
  volume: Record<Sound, number>;
};
export const initialMix: Mix = {
  pip: [],
  volume: { system: 1, mic: 1, mobile: 1 },
};
export function view(mix: Mix, key: Picture): View {
  return mix.views?.[key] ?? { shape: "原比例", scale: 0.29, mirror: false, turn: 0 };
}
// Freeze effective rotations into cuts so playback never reads live device state.
export function oriented(mix: Mix, angles: Partial<Record<Picture, number>>, keys: Picture[], monitor = false): Mix {
  const views: Mix["views"] = monitor ? {} : { ...mix.views };
  for (const key of keys) {
    const v = view(mix, key);
    const automatic = angles[key] ?? 0;
    const manual = v.manual ?? (v.turn !== 0 && v.automatic === undefined);
    const orientation = { phoneFrame: v.phoneFrame, automatic, manual, turn: manual ? v.turn : automatic };
    // Director mode changes which source is on air, while the source's shape,
    // mirror and phone frame remain part of its reusable style.
    views[key] = { ...v, ...orientation };
  }
  return { ...mix, views };
}
export function layout(mix: Layout): Layout {
  return { pip: mix.pip, main: mix.main, views: mix.views };
}
export function layoutAt(mix: Mix, clip: Clip, at: number) {
  const cuts = clip.cuts || [];
  // A long drag can add many events. Seek directly to the last one at the playhead.
  let lo = 0,
    hi = cuts.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (cuts[mid].at <= at) lo = mid + 1;
    else hi = mid;
  }
  const cut = cuts[lo - 1];
  return cut ? { ...mix, ...layout(cut) } : mix;
}
export function switches(clips: Clip[]) {
  let offset = 0;
  return clips.flatMap((clip) => {
    const base = offset;
    offset += clip.to - clip.from;
    const keys = pictures(clip.sources);
    return (clip.cuts || []).flatMap((c, i, cuts) => {
      const prev = cuts[i - 1];
      if (!prev || c.at < clip.from || c.at >= clip.to) return [];
      const before = program(prev, keys),
        after = program(c, keys);
      if (!after.length || (before.length === after.length && before.every((key, i) => key === after[i]))) return [];
      const name =
        before[0] !== after[0] ? titleOf(after[0], clip.names || {}) : after.length > 1 ? "画中画" : "仅主画面";
      return [{ at: base + c.at - clip.from, name }];
    });
  });
}
export function locate(clips: Clip[], ms: number) {
  for (const clip of clips) {
    const length = clip.to - clip.from;
    if (ms < length || clip === clips[clips.length - 1])
      return { clip, at: clip.from + Math.min(ms, Math.max(0, length - 1)) };
    ms -= length;
  }
}
// The monitor panel never participates in composition. Only explicit
// picture-in-picture selections can add a second image to the output.
export function program(mix: Layout, keys: Picture[]) {
  const main = mix.main && keys.includes(mix.main) ? mix.main : keys[0];
  return main ? [main, ...mix.pip.filter((k) => k !== main && keys.includes(k))] : [];
}
export function setView(mix: Mix, key: Picture, patch: Partial<View>) {
  return { views: { ...mix.views, [key]: { ...view(mix, key), ...patch } } };
}
export type Quality = { width?: number; height: number; fps: number; mbps: number };
// Older projects only store the height of a 16:9 output.
export function canvasSize(q: Quality) {
  const width = q.width ?? Math.round((q.height * 16) / 9);
  return { width, height: q.height, aspect: width / q.height };
}
export type Media = Partial<Record<Source, Blob>>;
export type Clip = {
  id: string;
  from: number;
  to: number;
  ink: Ink[];
  marks: number[];
  sources: Source[];
  cuts?: Cut[];
  names?: Titles;
};
export type Take = { clips: Clip[]; mix: Mix };
export type Scene = { id: string; title: string; script: string; take?: Take; previous?: Take };
export type Project = {
  id: string;
  name: string;
  current: string;
  scenes: Scene[];
  quality: Quality;
  outline: boolean;
  mix: Mix;
  delay: number;
  speed: number;
  font: number;
};
export const uid = () => crypto.randomUUID();
export const blank = (title = "", script = ""): Scene => ({ id: uid(), title, script });
export function createProject(): Project {
  const first = blank();
  return {
    id: uid(),
    name: "未命名录制",
    scenes: [first],
    current: first.id,
    quality: { height: 1080, fps: 30, mbps: 8 },
    outline: false,
    mix: initialMix,
    delay: 0,
    speed: 32,
    font: 24,
  };
}

export function clock(ms: number, precise = false) {
  const seconds = Math.floor(ms / 1000);
  const pair = (n: number) => String(n).padStart(2, "0");
  return (
    (seconds >= 3600 ? pair(Math.floor(seconds / 3600)) + ":" : "") +
    pair(Math.floor(seconds / 60) % 60) +
    ":" +
    pair(seconds % 60) +
    (precise ? "." + Math.floor((ms % 1000) / 100) : "")
  );
}

export const duration = (clips: Clip[] = []) => clips.reduce((t, c) => t + c.to - c.from, 0);
export function slice(clips: Clip[], start: number, end: number) {
  let offset = 0;
  return clips.flatMap((clip) => {
    const from = Math.max(clip.from, clip.from + start - offset);
    const to = Math.min(clip.to, clip.from + end - offset);
    offset += clip.to - clip.from;
    return to > from ? [{ ...clip, from, to }] : [];
  });
}
export function timeline(project: Project) {
  let end = 0;
  return project.scenes.map((scene, i) => {
    const start = end;
    end += duration(scene.take?.clips);
    return { scene, index: i, title: scene.title.trim() || "第 " + (i + 1) + " 段", start, end };
  });
}
export function replaceScene(project: Project, id: string, patch: Partial<Scene>) {
  return { ...project, scenes: project.scenes.map((s) => (s.id === id ? { ...s, ...patch } : s)) };
}

let connection: Promise<IDBDatabase> | undefined;
function database() {
  return (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("loop.recording", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("projects", { keyPath: "id" });
      request.result.createObjectStore("media");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((e) => {
    connection = undefined;
    throw e;
  }));
}
async function read<T>(table: string, id?: string): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const store = db.transaction(table).objectStore(table);
    const req = id ? store.get(id) : store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export async function loadProjects() {
  const projects = await read<Project[]>("projects");
  // Older projects stored the monitor arrangement in every recorded cut.
  // Retain actual picture-in-picture edits, without importing the old grid.
  function upgrade(item: Layout, keys: Picture[]) {
    if (item.pip) return;
    const old = item as Layout & { split?: boolean; director?: boolean };
    const visible = keys.filter((k) => !(old.views?.[k] as (View & { hidden?: boolean }) | undefined)?.hidden);
    if (visible.length && (!old.main || !visible.includes(old.main))) old.main = visible[0];
    item.pip = visible.filter((k) => {
      const placement = (old.views?.[k] as (View & { placement?: string }) | undefined)?.placement;
      return k !== old.main && (placement === "overlay" || (!placement && !old.split && !old.director));
    });
  }
  for (const project of projects) {
    upgrade(project.mix, []);
    for (const scene of project.scenes) {
      for (const take of [scene.take, scene.previous]) {
        if (!take) continue;
        upgrade(take.mix, pictures(take.clips[0]?.sources || []));
        for (const clip of take.clips) for (const cut of clip.cuts || []) upgrade(cut, pictures(clip.sources));
      }
    }
  }
  return projects;
}
export async function material(id: string) {
  const data = await read<Media>("media", id);
  if (!data) throw Error("找不到本段素材，请恢复上一版或重录");
  return data;
}
function ids(project?: Project) {
  return new Set(
    project?.scenes.flatMap((s) => [s.take, s.previous].flatMap((t) => t?.clips.map((c) => c.id) || [])),
  );
}
// A retake changes the timeline and the media in one transaction. Keep files
// referenced by trimmed ranges or the previous version, even when shared.
export async function store(
  old: Project | undefined,
  next: Project | undefined,
  asset?: { id: string; media: Media },
) {
  const db = await database();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["projects", "media"], "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || Error("本机空间不足"));
    const media = tx.objectStore("media");
    if (asset) media.add(asset.media, asset.id);
    const keep = ids(next);
    for (const id of ids(old)) if (!keep.has(id)) media.delete(id);
    if (next) tx.objectStore("projects").put(next);
    else if (old) tx.objectStore("projects").delete(old.id);
  });
}
