import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SpaceProps } from "../sdk";
import {
  blank,
  clock,
  createProject,
  canvasSize,
  duration,
  loadProjects,
  material,
  titleOf,
  layout,
  layoutAt,
  oriented,
  program,
  setView,
  view,
  type Point,
  locate,
  pictures,
  sounds,
  switches,
  replaceScene,
  slice,
  store,
  uid,
  type Mix,
  type Project,
  type Scene,
  type Ink,
  type Take,
  type Clip,
  type Source,
  type Picture,
  type Rect,
  type Media,
} from "./model";
import { clamp, cropFrame, dimensions, full, type Frames } from "./drawing";
import { begin, render, still, stop } from "./media";
import { Mixer, Sources, useInputs, type Bridge } from "./inputs";
import { Prompter } from "./Prompter";
import { Director, Monitors } from "./Director";
import { CropEditor } from "./CropEditor";
import { Stage, Glyph } from "./Stage";
import { Annotations } from "./Annotations";
import { framedAspect } from "./PhoneFrame";
import { SizeDialog, SizeButton, QualityPicker } from "./CanvasSize";
import { AITrimDialog, type Candidate } from "./AITrimDialog";
import { ExportDialog, exportSources } from "./ExportDialog";
import { Timeline } from "./Timeline";
import "./style.css";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const last = "loop.recording.current";

export default function Recording({ recording, toast }: SpaceProps) {
  const [projects, list] = useState<Project[]>();
  const [id, select] = useState(() => localStorage.getItem(last));
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    loadProjects()
      .then((items) => {
        if (active) list(items.length ? items : [createProject()]);
      })
      .catch((e) => {
        if (active) fail(message(e));
      });
    return () => {
      active = false;
    };
  }, [attempt]);
  if (!recording) return <p>当前宿主未提供录制功能</p>;
  if (error)
    return (
      <p role="alert">
        本机项目读取失败 · {error}{" "}
        <button
          className="btn"
          onClick={() => {
            fail("");
            retry(attempt + 1);
          }}
        >
          重试
        </button>
      </p>
    );
  if (!projects) return <p role="status">正在读取本机项目…</p>;
  const project = projects.find((p) => p.id === id) || projects[0];
  function choose(next: Project, items: Project[]) {
    if (!projects?.some((p) => p.id === next.id))
      void store(undefined, next).catch((e) => toast("项目创建失败 · " + message(e), true));
    list(items);
    select(next.id);
    localStorage.setItem(last, next.id);
  }
  return (
    <Studio key={project.id} initial={project} projects={projects} choose={choose} bridge={recording} toast={toast} />
  );
}

type Intent = { scene: Scene; prefix: Clip[]; retake: boolean };
type Mode = "idle" | "count" | "record" | "save" | "play" | "export" | "download";
type Pending = { project: Project; asset: { id: string; media: Media } };

function Studio({
  initial,
  projects,
  choose,
  bridge,
  toast,
}: {
  initial: Project;
  projects: Project[];
  choose: (next: Project, items: Project[]) => void;
  bridge: Bridge;
  toast: SpaceProps["toast"];
}) {
  const [project, display] = useState(initial);
  const latest = useRef(initial);
  const [mode, setMode] = useState<Mode>("idle");
  const [paused, pause] = useState(false);
  const [position, setPosition] = useState(0);
  const [length, setLength] = useState(0);
  const [count, setCount] = useState(0);
  const [notice, tell] = useState("");
  const [error, warn] = useState("");
  const [dirty, unsaved] = useState("");
  const [lost, recover] = useState<Pending>();
  const [edit, editing] = useState(false);
  const [retakeAt, arm] = useState<number>();
  const [safe, setSafe] = useState(() => localStorage.getItem("loop.recording.safe") !== "off");
  const [showScript, setScript] = useState(false);
  const [folded, setFolded] = useState(() => localStorage.getItem("loop.recording.sourcesFolded") === "1");
  function showSources(open: boolean, script = false) {
    setScript(script);
    setFolded(!open);
    localStorage.setItem("loop.recording.sourcesFolded", open ? "0" : "1");
  }
  const [autoplay, queue] = useState(false);
  const [cursor, seek] = useState(0);
  const [frame, setFrame] = useState<Awaited<ReturnType<typeof still>>>();
  const [trim, range] = useState<[number, number]>([0, 0]);
  const [sizing, setSizing] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [monitoring, monitor] = useState(true);
  const [focus, focusLayer] = useState<Picture>();
  const [split, setSplit] = useState<number>();
  const [watch, watchSource] = useState<Picture>();
  const [excluded, exclude] = useState<Picture[]>([]);
  const previousKeys = useRef<Picture[]>([]);
  const [compact, fold] = useState(false);
  const [cropping, selectArea] = useState(false);
  const openedForCrop = useRef(false);
  const [crop, area] = useState<Rect>(full);
  const [markCount, mark] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const previewInk = useRef<Ink[]>([]);
  const capture = useRef<ReturnType<typeof begin> | null>(null);
  const finishOnLeave = useRef<() => Promise<void>>(async () => {});
  const intent = useRef<Intent | null>(null);
  const running = useRef<AbortController | null>(null);
  const restore = useRef<(() => Promise<void>) | null>(null);
  const mounted = useRef(true);
  const saving = useRef(false);
  const [result, keep] = useState<{ file: Blob; name: string }>();
  const scene = project.scenes.find((s) => s.id === project.current)!;
  const q = project.quality,
    take = scene.take,
    total = duration(take?.clips);
  const recorded = project.scenes.filter((s) => s.take);
  const active = mode === "record",
    playing = mode === "play" || mode === "export";
  const idle = mode === "idle";
  const input = useInputs(bridge, q.fps, fault, () => area(full));
  const liveKeys = pictures(Object.keys(input.frames) as Source[]);
  const selected = liveKeys.filter((k) => !excluded.includes(k));
  const visibleKeys = monitoring ? liveKeys : selected;
  const ready = selected.length > 0;
  const watching = watch && liveKeys.includes(watch) ? watch : liveKeys[0];
  function toggleRecording(key: Picture) {
    if (!idle) return;
    exclude((keys) => (keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]));
  }
  const muted = !input.tracks.system && !input.tracks.mobile && !input.tracks.mic;
  const locked = !idle || cropping || !!input.busy || !!lost;
  const time = () => capture.current?.elapsed() ?? 0;
  const sceneMix = () =>
    latest.current.scenes.find((s) => s.id === latest.current.current)?.take?.mix || latest.current.mix;
  const saveId = useRef(0);
  const at = edit && take ? locate(take.clips, cursor) : undefined;
  useEffect(() => {
    if (!edit || !take || !idle || autoplay) return;
    const controller = new AbortController();
    let loaded: Awaited<ReturnType<typeof still>>;
    const timer = setTimeout(() => {
      void still(take.clips, cursor, controller.signal)
        .then((f) => {
          if (controller.signal.aborted) {
            f?.close();
            return;
          }
          loaded = f;
          setFrame(f);
        })
        .catch((e) => {
          if (!controller.signal.aborted) warn(message(e));
        });
    }, 60);
    return () => {
      clearTimeout(timer);
      controller.abort();
      loaded?.close();
      setFrame(undefined);
    };
  }, [at?.clip.id, at?.clip.from, at?.clip.to, cursor, edit, idle, autoplay]);

  async function share(region: boolean) {
    warn("");
    tell("");
    if (await input.toggle("desktop")) {
      if (!region) return;
      openedForCrop.current = true;
      selectArea(true);
    }
  }
  function closeCrop(r?: Rect) {
    if (r) {
      area(r);
      void input.setOverlay?.(r);
    }
    else if (openedForCrop.current && input.tracks.desktop) {
      void input.toggle("desktop");
    }
    openedForCrop.current = false;
    selectArea(false);
  }
  function fault(reason: string, source?: Source) {
    const monitorOnly =
      source && excluded.includes(source as Picture) && !(source === "desktop" && input.tracks.system);
    if (monitorOnly && (active || mode === "count" || playing)) {
      warn(reason + "，其他来源不受影响");
      return;
    }
    openedForCrop.current = false;
    selectArea(false);
    warn(reason);
    if (capture.current) void finish(true);
    running.current?.abort();
  }
  function commit(next: Project, asset?: Pending["asset"]) {
    const old = latest.current;
    const id = ++saveId.current;
    return store(old, next, asset)
      .then(() => {
        if (saveId.current === id) unsaved("");
      })
      .catch((e) => {
        unsaved("保存失败，请检查本机剩余空间 · " + message(e));
        throw e;
      });
  }
  function apply(next: Project) {
    latest.current = next;
    display(next);
  }
  function change(data: Partial<Project>) {
    if (saving.current || lost) return;
    const next = { ...latest.current, ...data };
    // While dragging during a take, write the timed transforms together with
    // that take instead of opening a new storage transaction for every pixel.
    if (!capture.current || !data.mix) void commit(next).catch(() => {});
    apply(next);
    if (data.current) {
      editing(false);
      pause(false);
      arm(undefined);
      seek(0);
      setPosition(0);
      previewInk.current = [];
    }
  }
  async function deleteScene(target: Scene, keepText: boolean) {
    const base = latest.current;
    const index = base.scenes.indexOf(target);
    if (index < 0 || saving.current || capture.current || running.current) throw Error("段落状态已更新");
    const scenes = base.scenes.slice();
    if (keepText) scenes[index] = { ...target, take: undefined, previous: undefined };
    else scenes.splice(index, 1);
    if (!scenes.length) scenes.push(blank());
    const selected = target.id === base.current;
    const next = {
      ...base,
      scenes,
      current: selected ? scenes[Math.min(index, scenes.length - 1)].id : base.current,
    };
    saving.current = true;
    setMode("save");
    try {
      // Only update the UI after the project and now-unused tracks are
      // removed together. A failed transaction leaves the original available.
      await store(base, next);
      apply(next);
      unsaved("");
      if (selected) {
        editing(false);
        pause(false);
        arm(undefined);
        seek(0);
        setPosition(0);
        previewInk.current = [];
      }
      keep(undefined);
      tell(keepText ? "已删除录制，标题和提词已保留" : "已删除第 " + (index + 1) + " 段");
    } finally {
      saving.current = false;
      setMode("idle");
    }
  }
  async function removeAI(ids: string[]) {
    const base = latest.current;
    const scenes = base.scenes.filter((item) => !ids.includes(item.id));
    const nextScenes = scenes.length ? scenes : [blank()];
    const next = {
      ...base,
      scenes: nextScenes,
      current: ids.includes(base.current) ? nextScenes[0].id : base.current,
    };
    saving.current = true;
    setMode("save");
    try {
      await store(base, next);
      apply(next);
      editing(false);
      keep(undefined);
      tell("已删除 " + ids.length + " 个候选错误段落");
      setAiOpen(false);
    } catch (e) {
      warn(message(e));
    } finally {
      saving.current = false;
      setMode("idle");
    }
  }
  function exportAIReport(candidates: Candidate[]) {
    const report = {
      format: "loop-recording-ai-edit-v1",
      generatedAt: new Date().toISOString(),
      project: project.name,
      quality: project.quality,
      scenes: project.scenes.map((item, index) => ({
        id: item.id,
        index,
        title: item.title,
        script: item.script,
        duration: item.take ? duration(item.take.clips) : 0,
        sources: item.take ? Array.from(new Set(item.take.clips.flatMap((clip) => clip.sources))) : [],
        clips: item.take?.clips.map((clip) => ({ id: clip.id, from: clip.from, to: clip.to, marks: clip.marks, cuts: clip.cuts })) || [],
      })),
      candidates,
    };
    void download(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), `${project.name || "录制"}-AI初剪分析.json`);
  }
  function patch(data: Partial<Scene>) {
    change({ scenes: replaceScene(latest.current, scene.id, data).scenes });
    if ("previous" in data) {
      arm(undefined);
      range([0, duration(data.take?.clips)]);
      seek(0);
    }
  }
  const currentMix = edit && take && at ? layoutAt(take.mix, at.clip, at.at) : project.mix;
  // Monitoring is local UI state. Neither clicks nor number keys can change
  // the recorder's tracks, timed edits, or default output source.
  const directing = monitoring && !edit;
  const liveMix = oriented(project.mix, input.angles, liveKeys);
  function directorMain(mix: Mix, main?: Picture) {
    if (!main) return mix;
    return {
      ...mix,
      main,
      pip: [],
      views: { ...mix.views, [main]: { ...view(mix, main), size: 1, mainPos: { x: 0.5, y: 0.5 } } },
    };
  }
  const previewMix = edit
    ? currentMix
    : directing
      ? directorMain(oriented(project.mix, input.angles, liveKeys, true), watching)
      : liveMix;
  const angles = useRef(input.angles);
  angles.current = input.angles;
  function recordingMix(mix: Mix, asDirector = monitoring) {
    const orientedMix = oriented(mix, angles.current, selected, asDirector);
    return asDirector ? directorMain(orientedMix, selected[0]) : orientedMix;
  }
  function recordLayout(mix: Mix, asDirector = monitoring) {
    const writer = capture.current;
    if (!writer) return;
    const cut = { at: writer.elapsed(), ...layout(recordingMix(mix, asDirector)) };
    const last = writer.cuts[writer.cuts.length - 1];
    if (last.at > 0 && cut.at - last.at < 16 && cut.main === last.main) writer.cuts.pop();
    writer.cuts.push(cut);
  }
  useEffect(() => {
    if (active) recordLayout(latest.current.mix);
  }, [input.angles]);
  const mainKey = program(previewMix, pictures(at?.clip.sources || visibleKeys))[0];
  const [ratios, setRatios] = useState<Partial<Record<Picture, number>>>({});
  useEffect(() => {
    const videos = Object.values(input.frames);
    function resize() {
      const next: typeof ratios = {};
      for (const key of liveKeys) {
        const frame = input.frames[key];
        if (frame) {
          const { w, h } = dimensions(frame);
          if (w && h) next[key] = w / h;
        }
      }
      setRatios(next);
    }
    resize();
    videos.forEach((v) => v?.addEventListener("resize", resize));
    return () => videos.forEach((v) => v?.removeEventListener("resize", resize));
  }, [liveKeys.join("|")]);
  function ratio(key: Picture) {
    const r = ratios[key] || 16 / 9;
    return view(previewMix, key).turn % 180 ? 1 / r : r;
  }
  function dropSource(key: Picture, at: Point) {
    if (!mainKey || key === mainKey || (locked && !active) || edit) return;
    if (!selected.includes(key) || !selected.includes(mainKey)) {
      warn((active ? "暂停后，" : "") + "请先勾选主画面和拖入来源的「录制」，仅监看的画面不能加入成片");
      return;
    }
    const v = view(liveMix, key);
    const size = v.freeSize ?? (ratio(key) < 1 ? 0.65 : 0.32);
    const aspect = framedAspect(ratio(key), v.phoneFrame) / canvasSize(q).aspect;
    const w = size * Math.min(1, aspect),
      h = size * Math.min(1, 1 / aspect);
    const pos = {
      x: clamp((at.x - w / 2) / Math.max(0.001, 1 - w)),
      y: clamp((at.y - h / 2) / Math.max(0.001, 1 - h)),
    };
    const pip = directing ? [key] : [...project.mix.pip.filter((k) => k !== key), key];
    if (directing) monitor(false);
    focusLayer(key);
    canvas.current?.focus({ preventScroll: true });
    update({ ...setView(liveMix, key, { pos, freeSize: size }), main: mainKey, pip }, false);
  }
  function setMonitoring(value: boolean) {
    if ((locked && !active) || edit || value === monitoring) return;
    if (!value && liveKeys.length && !selected.length) {
      warn("请先勾选要放入画布的视频源");
      return;
    }
    monitor(value);
    focusLayer(undefined);
    if (value) {
      if (active) recordLayout(latest.current.mix, true);
    } else {
      const existing = project.mix.main && selected.includes(project.mix.main) ? project.mix.main : undefined;
      const main = existing ?? (selected.includes(watching) ? watching : selected[0]);
      const pip = existing
        ? project.mix.pip.filter((k) => k !== main && selected.includes(k))
        : selected.filter((k) => k !== main);
      update({ main, pip }, false);
    }
  }
  useEffect(() => {
    const before = previousKeys.current;
    previousKeys.current = selected;
    if (monitoring || edit || !idle || selected.length < 2) return;
    const main = project.mix.main && selected.includes(project.mix.main) ? project.mix.main : selected[0];
    const added = selected.filter((k) => k !== main && !before.includes(k) && !project.mix.pip.includes(k));
    if (added.length) change({ mix: { ...project.mix, main, pip: [...project.mix.pip, ...added] } });
  }, [selected.join("|"), monitoring, edit, idle]);
  function update(data: Partial<Mix>, asDirector = monitoring) {
    const switchView = !("volume" in data);
    if (edit && take && at) {
      if (switchView) {
        const point = { ...layout({ ...currentMix, ...data }), at: at.at };
        const cuts = [...(at.clip.cuts || []).filter((c) => c.at !== point.at), point].sort((a, b) => a.at - b.at);
        const clips = take.clips.map((c) => (c === at.clip ? { ...c, cuts } : c));
        patch({ take: { ...take, clips } });
      } else patch({ take: { ...take, mix: { ...sceneMix(), ...data } } });
    } else {
      const mix = { ...latest.current.mix, ...data };
      if (switchView) recordLayout(mix, asDirector);
      change({ mix });
    }
  }
  useEffect(() => {
    mounted.current = true;
    const guard = (e: BeforeUnloadEvent) => {
      if (capture.current || saving.current || document.querySelector("[data-recording-busy]")) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("beforeunload", guard);
    return () => {
      mounted.current = false;
      if (capture.current) void finishOnLeave.current();
      else void commit(latest.current).catch(() => {});
      running.current?.abort();
      window.removeEventListener("beforeunload", guard);
      if (restore.current) void restore.current().catch(() => {});
    };
  }, []);
  useEffect(() => {
    const hide = () => {
      if (!document.hidden) return;
      // Losing focus is expected while demonstrating another desktop window.
      running.current?.abort();
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  });
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setPosition(time()), 80);
    return () => clearInterval(id);
  }, [active]);

  const cropped = useRef<HTMLCanvasElement | null>(null);
  if (!cropped.current) cropped.current = document.createElement("canvas");
  const desk = input.frames.desktop;
  const useCrop = !!desk && (crop.w < 1 || crop.h < 1) && !cropping;
  useEffect(() => {
    if (!desk || !useCrop) return;
    const output = cropped.current!;
    cropFrame(desk, crop, output, true);
    const id = setInterval(() => cropFrame(desk, crop, output, false), 1000 / q.fps);
    return () => clearInterval(id);
  }, [desk, useCrop, crop, q.fps]);
  const cutStream = useRef<MediaStream | null>(null);

  async function saveTake(data: Pending) {
    saving.current = true;
    setMode("save");
    try {
      await commit(data.project, data.asset);
      apply(data.project);
      recover(undefined);
      tell(
        (intent.current?.retake ? "已重录，可恢复上一版" : "本段已保存") +
          " · " +
          clock(duration(data.project.scenes.find((s) => s.id === data.project.current)?.take?.clips), true),
      );
      if (!mounted.current) toast("离开录制时已保存本段");
    } catch (e) {
      recover(data);
      if (!mounted.current) toast("录制保存失败 · " + message(e), true);
    } finally {
      saving.current = false;
      setMode("idle");
    }
  }
  async function finish(hold: boolean) {
    const writer = capture.current,
      target = intent.current;
    if (!writer || !target || saving.current) return;
    capture.current = null;
    saving.current = true;
    setMode("save");
    pause(hold);
    const base = latest.current;
    try {
      const { media, ...record } = await writer.finish();
      const clip = { id: uid(), from: 0, ...record };
      const previous = target.scene.take;
      const mix = target.prefix.length && previous ? previous.mix : base.mix;
      const next = replaceScene(base, target.scene.id, { take: { clips: [...target.prefix, clip], mix }, previous });
      await saveTake({ project: next, asset: { id: clip.id, media } });
    } catch (e) {
      warn(message(e));
      saving.current = false;
      setMode("idle");
    } finally {
      stop(cutStream.current || undefined);
      cutStream.current = null;
      intent.current = null;
      previewInk.current = [];
      setPosition(0);
    }
  }
  finishOnLeave.current = () => finish(true);

  async function start(retake = retakeAt !== undefined, at = retakeAt ?? 0) {
    if (locked || capture.current || running.current || saving.current) return;
    if (retake && !ready) {
      editing(false);
      arm(at);
      warn("");
      tell("");
      return;
    }
    if (!ready) {
      warn(liveKeys.length ? "请勾选至少一路要录制的画面" : "请先开启一个画面来源");
      return;
    }
    warn("");
    tell("");
    let target = scene;
    let next = project;
    if (!retake && scene.take) {
      const i = project.scenes.indexOf(scene);
      const later = project.scenes.slice(i + 1);
      const pending = project.outline ? later.find((s) => !s.take) : later[0]?.take ? undefined : later[0];
      target = pending || blank("", project.outline ? "" : scene.script);
      const scenes = project.scenes.slice();
      if (!pending) scenes.splice(i + 1, 0, target);
      next = { ...project, current: target.id, scenes };
    }
    editing(false);
    const controller = (running.current = new AbortController());
    try {
      if (next.delay) {
        setMode("count");
        for (let n = next.delay; n > 0; n--) {
          setCount(n);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          controller.signal.throwIfAborted();
        }
      }
      // Filter before constructing any encoder, including the cropped desktop track.
      const tracks = { ...input.tracks };
      for (const key of liveKeys) if (!selected.includes(key)) delete tracks[key];
      if (useCrop && tracks.desktop) {
        cutStream.current = cropped.current!.captureStream(q.fps);
        tracks.desktop = cutStream.current.getVideoTracks()[0];
      }
      intent.current = { scene: target, retake, prefix: at && take ? slice(take.clips, 0, at) : [] };
      const mix = recordingMix(latest.current.mix);
      const names = { ...input.names };
      for (const key of liveKeys) if (!selected.includes(key)) delete names[key];
      const writer = (capture.current = begin(tracks, q, mix, names, () =>
        fault("编码中断，请检查来源并降低清晰度"),
      ));
      if (next !== project) {
        const fresh = latest.current;
        change({
          current: next.current,
          scenes: next.scenes.map((s) => fresh.scenes.find((old) => old.id === s.id) ?? s),
        });
      }
      arm(undefined);
      writer.ink.push(...previewInk.current.filter((t) => t.until === undefined));
      setPosition(0);
      mark(0);
      pause(false);
      setMode("record");
    } catch (e) {
      if (!controller.signal.aborted) warn(message(e));
      stop(cutStream.current || undefined);
      cutStream.current = null;
      setMode("idle");
    } finally {
      running.current = null;
    }
  }
  function marker() {
    const w = capture.current;
    if (!w) return;
    w.marks.push(w.elapsed());
    mark(w.marks.length);
  }
  function jump(target: Scene, ms: number, startPlaying: boolean) {
    if (!target.take || (!idle && mode !== "play")) return;
    if (mode === "play") running.current?.abort();
    if (target.id !== scene.id) change({ current: target.id });
    const end = duration(target.take.clips);
    if (!edit || target.id !== scene.id) range([0, end]);
    arm(undefined);
    tell("");
    editing(true);
    setScript(false);
    seek(Math.max(0, Math.min(ms, end)));
    queue(startPlaying && ms < end - 1);
  }
  // Wait for both the previous player to release its tracks and React to
  // switch the selected scene before playing from the requested time.
  useEffect(() => {
    if (!idle || !autoplay) return;
    queue(false);
    if (edit && take) void play(false, false, cursor);
  }, [idle, autoplay, edit, take, cursor]);
  function retake(ms: number) {
    if (mode !== "play") {
      void start(true, ms);
      return;
    }
    running.current?.abort();
    editing(false);
    arm(ms);
    setScript(false);
  }
  function trimTake() {
    if (!take || locked || trim[0] < 0 || trim[1] > total || trim[1] - trim[0] < 200) return;
    const clips = slice(take.clips, ...trim);
    patch({ take: { ...take, clips }, previous: take });
    seek(Math.min(duration(clips), Math.max(0, cursor - trim[0])));
  }
  async function download(file: Blob, name: string) {
    setMode("download");
    keep({ file, name });
    try {
      const path = await bridge.save(file, name);
      if (path) {
        tell("已导出 · " + path);
        keep(undefined);
      } else tell("已取消保存，可以重新选择位置");
    } catch (e) {
      warn(message(e));
    } finally {
      setMode("idle");
    }
  }

  async function sourceFile(n: number, key: Source) {
    const clip = take?.clips[n];
    if (!clip || locked) return;
    setMode("download");
    warn("");
    tell("");
    keep(undefined);
    try {
      const file = (await material(clip.id))[key];
      if (!file?.size) throw Error("未找到该轨素材");
      const name = titleOf(key, clip.names || {});
      await download(
        file,
        [
          project.name,
          "第" + (project.scenes.indexOf(scene) + 1) + "段",
          "素材" + (n + 1),
          clip.sources.indexOf(key) + 1,
          name,
        ].join("-"),
      );
    } catch (e) {
      warn(message(e));
      setMode("idle");
    }
  }
  async function fastExport(source: Picture) {
    if (locked) return;
    const clip = recorded.flatMap((item) => item.take?.clips || []).find((item) => item.sources.includes(source));
    if (!clip) {
      warn("没有找到可直接导出的原始素材");
      return;
    }
    try {
      const file = (await material(clip.id))[source];
      if (!file?.size) throw Error("未找到该来源的原始素材");
      await download(file, `${project.name || "录制"}-${titleOf(source, clip.names || {})}-原片`);
    } catch (e) {
      warn(message(e));
    }
  }
  async function play(exporting = false, all = false, from = 0, exportMix?: Mix) {
    if (!idle || running.current) return;
    let takes: Take[] = all ? recorded.map((s) => s.take!) : take ? [take] : [];
    if (!takes.length || !canvas.current) return;
    if (!all && from) takes = [{ ...takes[0], clips: slice(takes[0].clips, from, total) }];
    if (!takes[0].clips.length) return;

    if (exporting) keep(undefined);
    const controller = (running.current = new AbortController());
    warn("");
    tell("");
    setMode(exporting ? "export" : "play");
    setPosition(from);
    setLength(takes.reduce((n, t) => n + duration(t.clips), from));
    try {
      const file = await render({
        canvas: canvas.current,
        quality: q,
        takes,
        signal: controller.signal,
        exporting,
        mix: exporting ? (exportMix ? () => exportMix : undefined) : sceneMix,
        sourceKeys:
          exporting && exportMix
            ? pictures([exportMix.main, ...exportMix.pip].filter((key): key is Picture => !!key))
            : undefined,
        progress: (ms) => {
          setPosition(ms + from);
          if (!exporting) seek(ms + from);
        },
      });
      if (file && !controller.signal.aborted)
        await download(
          file,
          (project.name.trim() || "录制") +
            (all ? "" : "-" + (scene.title || "第" + (project.scenes.indexOf(scene) + 1) + "段")),
        );
    } catch (e) {
      if (!controller.signal.aborted) warn(message(e));
    } finally {
      running.current = null;
      setPosition(0);
      setMode("idle");
    }
  }
  async function floating() {
    try {
      if (restore.current) {
        await restore.current();
        restore.current = null;
        fold(false);
      } else if (bridge.float) {
        const undo = await bridge.float();
        if (!mounted.current) {
          await undo();
          return;
        }
        restore.current = undo;
        fold(true);
      }
    } catch (e) {
      warn("悬浮窗口切换失败 · " + message(e));
    }
  }
  useLayoutEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || document.querySelector(".rec-confirm[open]")) return;
      if (e.key === "Escape") {
        if (document.querySelector(".rec-menu,.rec-window-box,.rec-text")) return;
        if (playing || mode === "count") running.current?.abort();
        else if (cropping) closeCrop();
        else if (compact) void floating();
        else if (edit) editing(false);
      }
      if (e.altKey && e.code === "KeyR" && !edit) {
        e.preventDefault();
        if (active) void finish(true);
        else void start();
      }
      if (e.altKey && e.code === "KeyM" && active) {
        e.preventDefault();
        marker();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const sources = Object.keys(input.tracks) as Source[];
  const width = desk ? 2 * Math.floor((dimensions(desk).w * crop.w) / 2) : 0;
  const height = desk ? 2 * Math.floor((dimensions(desk).h * crop.h) / 2) : 0;
  const preview: Frames = edit
    ? frame?.frames || {}
    : useCrop
      ? { ...input.frames, desktop: cropped.current! }
      : input.frames;
  const displayFrames =
    edit || directing || !excluded.length
      ? preview
      : (Object.fromEntries(selected.map((k) => [k, preview[k]])) as Frames);
  const controls = {
    keys: pictures(at?.clip.sources || visibleKeys),
    names: at?.clip.names ?? input.names,
    mix: previewMix,
    update: directing
      ? (patch: Partial<Mix>) => {
          if (patch.main) watchSource(patch.main);
          if (patch.views) {
            const views = { ...liveMix.views };
            for (const k of liveKeys) {
              const v = patch.views[k];
              if (v) views[k] = { ...view(liveMix, k), turn: v.turn, manual: v.manual, phoneFrame: v.phoneFrame };
            }
            update({ views });
          }
        }
      : update,
    locked: playing || mode === "save" || cropping || !!lost,
  };
  const director = (
    <Director
      {...controls}
      focus={focus}
      focusLayer={focusLayer}
      monitoring={directing}
      setMonitoring={setMonitoring}
      selectionLocked={locked}
      selected={selected}
      toggleRecording={toggleRecording}
      recording={active}
      compact={compact}
      review={edit}
    />
  );
  const editSources = Array.from(new Set(take?.clips.flatMap((c) => c.sources)));
  const options = projects.map((p) => (p.id === project.id ? project : p));
  const primary =
    retakeAt !== undefined
      ? "开始重录"
      : paused
        ? "继续录制"
        : scene.take
          ? project.outline
            ? "录制下一段"
            : "录制新段"
          : "开始录制";
  const sourcesHidden = folded && !edit && !compact && !cropping;
  const collapseSources = (
    <button
      type="button"
      className="btn sm gh rec-collapse rec-end"
      aria-controls="rec-inputs"
      aria-expanded="true"
      aria-label="收起录制来源"
      title="收起录制来源"
      onClick={() => showSources(false)}
    >
      <Glyph size={16} path="M3 4h18v16H3ZM9 4v16M16 9l-3 3 3 3" />
      收起
    </button>
  );
  const busy = active || mode === "count" || mode === "save" || mode === "download" || playing || !!lost;
  return (
    <div
      className={"space-layout rec-space" + (compact ? " rec-compact" : "")}
      data-recording-busy={busy || undefined}
    >
      <header className="space-header">
        <div className="space-heading">
          <h1>录制</h1>
        </div>
        <div className="space-actions">
          <input
            className="rec-name"
            aria-label="项目名称"
            value={project.name}
            maxLength={80}
            disabled={locked}
            onChange={(e) => change({ name: e.target.value })}
          />
          <select
            aria-label="切换项目"
            disabled={locked || !!dirty}
            value=""
            onChange={(e) => {
              const id = e.target.value;
              if (id === "new") {
                const fresh = createProject();
                choose(fresh, [...options, fresh]);
              } else if (id === "delete") {
                if (!confirm("删除当前项目的所有素材、历史版本和大纲？此操作无法撤销。")) return;
                const rest = options.filter((p) => p !== project);
                if (!rest.length) rest.push(createProject());
                void store(project, undefined)
                  .then(() => choose(rest[0], rest))
                  .catch((e) => warn(message(e)));
              } else choose(options.find((p) => p.id === id)!, options);
            }}
          >
            <option disabled value="">
              项目
            </option>
            <option value="new">＋ 新建项目</option>
            {options.map((p, i) => (
              <option key={p.id} disabled={p.id === project.id} value={p.id}>
                {i + 1} · {p.name || "未命名录制"}
              </option>
            ))}
            <option value="delete">删除当前项目…</option>
          </select>
        </div>
        <div className="space-actions rec-end">
          <QualityPicker
            quality={q}
            locked={locked}
            open={() => setSizing(true)}
            apply={(quality) => change({ quality })}
          />
          <select
            aria-label="帧率"
            value={q.fps}
            disabled={locked}
            onChange={(e) => change({ quality: { ...q, fps: +e.target.value } })}
          >
            {[24, 30, 60].map((n) => (
              <option key={n} value={n}>
                {n} fps
              </option>
            ))}
          </select>
          <select
            aria-label="视频码率"
            value={q.mbps}
            disabled={locked}
            onChange={(e) => change({ quality: { ...q, mbps: +e.target.value } })}
          >
            {[2, 4, 8, 12, 16, 24, 32, 48].map((n) => (
              <option key={n} value={n}>
                {n} Mbps
              </option>
            ))}
          </select>
          <button className="btn" disabled={locked || !recorded.length} onClick={() => setAiOpen(true)}>
            AI 智能初剪
          </button>
          <button className="btn pri" disabled={locked || !recorded.length} onClick={() => setExportOpen(true)}>
            <Glyph path="M12 16V3M7 8l5-5 5 5M4 15v5h16v-5" size={16} />
            导出成片
          </button>
        </div>
      </header>
      {sizing && <SizeDialog quality={q} close={() => setSizing(false)} apply={(quality) => change({ quality })} />}
      {aiOpen && (
        <AITrimDialog project={project} close={() => setAiOpen(false)} remove={removeAI} report={exportAIReport} />
      )}
      {exportOpen && recorded.length > 0 && (
        <ExportDialog
          sources={exportSources(recorded.flatMap((item) => item.take?.clips.flatMap((clip) => clip.sources) || []))}
          names={Object.assign({}, ...recorded.flatMap((item) => item.take?.clips.map((clip) => clip.names || {}) || []))}
          mix={project.mix}
          close={() => setExportOpen(false)}
          fast={(source) => void fastExport(source)}
          start={(exportMix) => {
            setExportOpen(false);
            void play(true, true, 0, exportMix);
          }}
        />
      )}
      {(dirty || error || notice || result || retakeAt !== undefined) && (
        <div className="rec-row rec-feedback" role={dirty || error ? "alert" : "status"}>
          <span>
            {dirty ||
              error ||
              (retakeAt !== undefined
                ? (ready ? "已就绪" : liveKeys.length ? "请勾选录制源" : "请开启画面来源") +
                  " · 将从本段 " +
                  clock(retakeAt, true) +
                  " 重录，保留上一版"
                : notice)}
          </span>
          {dirty && (
            <button
              className="btn sm"
              disabled={!idle}
              onClick={() => (lost ? void saveTake(lost) : void commit(project).catch(() => {}))}
            >
              重试保存
            </button>
          )}
          {result && (
            <button className="btn sm" disabled={!idle} onClick={() => void download(result.file, result.name)}>
              重新保存
            </button>
          )}
          {lost && (
            <button
              className="btn sm"
              disabled={!idle}
              onClick={() => {
                if (confirm("放弃本次未保存的录制？已保存的片段不受影响。")) {
                  recover(undefined);
                  unsaved("");
                  pause(false);
                }
              }}
            >
              放弃本次录制
            </button>
          )}
          {!dirty && (
            <button
              className="btn sm gh"
              onClick={() => {
                if (!error) arm(undefined);
                warn("");
                tell("");
                keep(undefined);
              }}
            >
              {retakeAt !== undefined && !error ? "取消重录" : "关闭"}
            </button>
          )}
        </div>
      )}
      <div className={"rec-grid" + (showScript ? " rec-show-script" : "") + (sourcesHidden ? " rec-folded" : "")}>
        <div className="rec-tabs">
          <button aria-pressed={!showScript} onClick={() => setScript(false)}>
            {edit ? "本段调整" : "录制来源"}
          </button>
          <button aria-pressed={showScript} onClick={() => setScript(true)}>
            提词器
          </button>
          {!edit && collapseSources}
        </div>
        <div id="rec-inputs" className="rec-panel rec-inputs">
          {!edit && (
            <div className="rec-row rec-inputs-heading">
              <h2>录制来源</h2>
              {collapseSources}
            </div>
          )}
          {edit && take ? (
            <>
              <div className="rec-row">
                <h2>本段调整</h2>
                <button
                  className="btn sm"
                  disabled={locked && mode !== "play"}
                  onClick={() => {
                    if (mode === "play") running.current?.abort();
                    editing(false);
                  }}
                >
                  返回录制
                </button>
              </div>
              <div className="rec-note">第 {project.scenes.indexOf(scene) + 1} 段 · 画面调整从当前位置生效</div>
              <Annotations
                key={scene.id + take.clips.map((c) => [c.id, c.from, c.to].join("/")).join("-")}
                clips={take.clips}
                locked={locked}
                seek={seek}
                save={(clips) => patch({ take: { ...take, clips } })}
              />
              <fieldset disabled={mode === "export" || mode === "download"} className="rec-edit">
                {sounds.some((s) => editSources.includes(s)) && <h3>本段混音</h3>}
                <Mixer mix={take.mix} update={update} sources={editSources} names={at?.clip.names} />
                <h3>保留范围 · 秒</h3>
                <div className="rec-row">
                  {trim.map((n, i) => (
                    <input
                      key={i}
                      type="number"
                      min={0}
                      max={total / 1000}
                      step={0.1}
                      aria-label={i ? "裁剪终点" : "裁剪起点"}
                      value={+(n / 1000).toFixed(3)}
                      onChange={(e) =>
                        range(i ? [trim[0], +e.target.value * 1000] : [+e.target.value * 1000, trim[1]])
                      }
                    />
                  ))}
                </div>
                <span className="rec-note">可拖动时间轴设起点和终点</span>
              </fieldset>
              {switches(take.clips).map(({ at, name }) => (
                <button
                  className="btn sm rec-cue"
                  key={"cut" + at}
                  disabled={locked}
                  onClick={() => seek(at)}
                  title={name}
                >
                  <span>切换 · {clock(at, true)}</span>
                  <span>{name}</span>
                </button>
              ))}
            </>
          ) : (
            <Sources
              inputs={input}
              bridge={bridge}
              locked={!idle || cropping || !!lost}
              mix={project.mix}
              update={update}
              area={width + " × " + height}
              share={share}
              crop={() => selectArea(true)}
              reset={() => area(full)}
            />
          )}
        </div>
        <div className="rec-center">
          <div className="rec-row rec-status">
            {sourcesHidden && (
              <>
                <button
                  type="button"
                  className="btn sm rec-expand"
                  aria-expanded="false"
                  aria-controls="rec-inputs"
                  aria-label="展开录制来源"
                  title="展开录制来源"
                  onClick={() => showSources(true)}
                >
                  <Glyph size={16} path="M3 4h18v16H3ZM9 4v16M14 9l3 3-3 3" />
                  录制来源
                </button>
                <button type="button" className="btn sm rec-expand-script" onClick={() => showSources(true, true)}>
                  提词器
                </button>
              </>
            )}
            <strong className={active ? "rec-hot" : ""}>
              {active
                ? "● 录制中"
                : mode === "play"
                  ? "回看本段"
                  : mode === "export"
                    ? "正在合成"
                    : mode === "save"
                      ? "正在保存"
                      : edit
                        ? "本段预览"
                        : paused
                          ? "已暂停"
                          : liveKeys.length
                            ? "实时预览"
                            : "等待画面"}
            </strong>
            <span className="rec-note">
              {playing
                ? clock(position, true) + " / " + clock(length, true)
                : edit
                  ? clock(cursor, true) + " / " + clock(total, true) + (sources.length ? " · 采集仍开启" : "")
                  : sources.length
                    ? (directing || selected.length !== liveKeys.length
                        ? "选录 " + selected.length + "/" + liveKeys.length
                        : liveKeys.length) +
                      " 路画面 · " +
                      (muted ? "无声音" : sounds.filter((k) => sources.includes(k)).length + " 路声音")
                    : "未连接来源"}
            </span>
            <SizeButton quality={q} locked={locked} open={() => setSizing(true)} />
            <button
              className="btn sm rec-safety"
              title="显示画面内侧 5% 的安全线，不会写入成片"
              aria-pressed={safe}
              onClick={() => {
                setSafe(!safe);
                localStorage.setItem("loop.recording.safe", safe ? "off" : "on");
              }}
            >
              安全区
            </button>
          </div>
          {!cropping && !compact && mode !== "export" && director}
          {cropping && desk ? (
            <CropEditor source={desk} initial={crop} done={closeCrop} />
          ) : (
            <div className="rec-program">
              <Stage
                canvas={canvas}
                focus={focus}
                focusLayer={focusLayer}
                monitorOnly={directing}
                aspect={
                  directing && !playing && mainKey && mainKey !== "desktop" && !q.width
                    ? framedAspect(ratio(mainKey), view(previewMix, mainKey).phoneFrame)
                    : undefined
                }
                canEdit={!controls.locked}
                names={controls.names}
                quality={q}
                frames={displayFrames}
                review={edit}
                mix={previewMix}
                update={update}
                ink={at?.clip.ink || capture.current?.ink || previewInk.current}
                elapsed={at ? () => at.at : time}
                safe={safe}
                recording={active}
                sharing={input.busy === "desktop"}
                busy={locked}
                playing={playing}
                share={share}
              />
              {!compact && mode !== "export" && controls.keys.length > 1 && (!edit || !!frame) && (
                <Monitors
                  {...controls}
                  frames={() => displayFrames}
                  monitoring={directing}
                  split={split}
                  setSplit={setSplit}
                  ratio={ratio}
                  drop={dropSource}
                  canvas={canvas}
                  focusLayer={focusLayer}
                  selectionLocked={locked}
                  selected={selected}
                  toggleRecording={toggleRecording}
                  recording={active}
                  readOnly={edit}
                />
              )}
            </div>
          )}
        </div>
        <Prompter
          project={project}
          scene={scene}
          change={change}
          patch={patch}
          active={active}
          locked={locked}
          compact={compact}
          onFloat={bridge.float && !edit && !playing && !cropping ? () => void floating() : undefined}
        />
      </div>
      {compact && director}
      {(!edit || mode === "export" || mode === "download") && (
        <div className="rec-controls">
          {!active && !playing && idle && (
            <select
              aria-label="开始倒计时"
              disabled={locked}
              value={project.delay}
              onChange={(e) => change({ delay: +e.target.value })}
            >
              <option value={0}>不倒计时</option>
              <option value={3}>倒计时 3 秒</option>
              <option value={5}>倒计时 5 秒</option>
            </select>
          )}
          <span className="rec-time mono">{clock(idle && paused ? total : position, true)}</span>
          {playing ? (
            <>
              <progress value={position} max={length || 1} />
              <button className="btn" onClick={() => running.current?.abort()}>
                取消导出
              </button>
            </>
          ) : mode === "count" ? (
            <button className="btn" onClick={() => running.current?.abort()}>
              取消倒计时 · {count}
            </button>
          ) : active ? (
            <>
              <button className="btn" onClick={marker} title="Alt + M">
                打点 {markCount || ""}
              </button>
              {markCount > 0 && (
                <button
                  className="btn gh"
                  onClick={() => {
                    const marks = capture.current?.marks;
                    if (marks) {
                      marks.pop();
                      mark(marks.length);
                    }
                  }}
                >
                  撤销打点
                </button>
              )}
              <button className="btn pri" onClick={() => void finish(true)} title="Alt + R">
                暂停
              </button>
              <button
                className="btn"
                onClick={() => {
                  void finish(false);
                  input.release();
                }}
              >
                结束录制
              </button>
            </>
          ) : idle ? (
            <>
              <button
                className="btn pri rec-start"
                disabled={locked || !ready}
                onClick={() => void start()}
                title="Alt + R"
              >
                <i />
                {primary}
              </button>
              {sources.length > 0 && (
                <button
                  className="btn gh"
                  onClick={() => {
                    input.release();
                    pause(false);
                    selectArea(false);
                  }}
                >
                  关闭采集
                </button>
              )}
            </>
          ) : (
            <span>{mode === "save" ? "正在保存本段…" : "正在保存成片…"}</span>
          )}
        </div>
      )}
      <Timeline
        project={project}
        scene={scene}
        change={change}
        patch={patch}
        locked={locked}
        active={active}
        position={position}
        reviewing={edit}
        playing={mode === "play"}
        cursor={cursor}
        jump={jump}
        pause={() => running.current?.abort()}
        retake={retake}
        remove={deleteScene}
        trim={trim}
        range={range}
        apply={trimTake}
        source={sourceFile}
        exportOne={() => void play(true)}
      />
    </div>
  );
}
