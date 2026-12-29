import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { clock, duration, timeline, titleOf, type Project, type Scene, type Source } from "./model";
import { clamp } from "./drawing";

type Props = {
  project: Project;
  scene: Scene;
  change: (data: Partial<Project>) => void;
  patch: (data: Partial<Scene>) => void;
  locked: boolean;
  active: boolean;
  reviewing: boolean;
  playing: boolean;
  position: number;
  cursor: number;
  jump: (scene: Scene, ms: number, play: boolean) => void;
  pause: () => void;
  remove: (scene: Scene, keepText: boolean) => Promise<void>;
  retake: (ms: number) => void;
  exportOne: () => void;
  source: (index: number, key: Source) => void;
  trim: [number, number];
  range: (v: [number, number]) => void;
  apply: () => void;
};

export function Timeline({
  project,
  scene,
  change,
  locked,
  active,
  reviewing,
  playing,
  position,
  cursor,
  jump,
  pause,
  remove,
  retake,
  exportOne,
  source,
  patch,
  trim,
  range,
  apply,
}: Props) {
  const rows = timeline(project);
  const total = rows[rows.length - 1].end;
  const index = project.scenes.indexOf(scene);
  const current = useRef<HTMLDivElement>(null);
  const [deleting, selectDelete] = useState<string>();
  const target = rows.find((row) => row.scene.id === deleting);
  function requestDelete(s: Scene) {
    if (locked && !playing) return;
    if (playing) pause();
    point(undefined);
    selectDelete(s.id);
  }
  const drag = useRef<{ x: number; moved: boolean } | null>(null);
  const [hover, point] = useState<{ id: string; ratio: number }>();
  const [more, menu] = useState<"tracks" | "other" | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = current.current;
    if (el && el.parentElement) {
      const list = el.parentElement;
      const rect = el.getBoundingClientRect(),
        bounds = list.getBoundingClientRect();
      if (rect.left < bounds.left) list.scrollLeft += rect.left - bounds.left;
      else if (rect.right > bounds.right) list.scrollLeft += rect.right - bounds.right;
    }
    menu(null);
  }, [scene.id, index]);
  useEffect(() => {
    if (!more) return;
    function close(e: Event) {
      if (!actions.current?.contains(e.target as Node)) menu(null);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") menu(null);
    }
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [more]);
  function move(by: number) {
    const scenes = project.scenes.slice();
    scenes.splice(index, 1);
    scenes.splice(index + by, 0, scene);
    change({ scenes });
  }
  const take = scene.take;
  const length = duration(take?.clips);
  const elapsed = reviewing ? cursor : 0;
  function ratio(e: PointerEvent<HTMLButtonElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width);
  }
  return (
    <section className="rec-panel rec-timeline" aria-label="分段时间轴">
      <div className="rec-row rec-timeline-head">
        <h2>时间轴</h2>
        <span className="rec-note">
          {rows.filter((r) => r.scene.take).length} 段已录 · {clock(total, true)}
        </span>
        {take && !active && (
          <>
            <button
              className="btn sm"
              disabled={locked && !playing}
              onClick={() => (playing ? pause() : jump(scene, elapsed >= length ? 0 : elapsed, true))}
            >
              {playing ? "暂停回看" : elapsed > 0 && elapsed < length ? "继续播放" : "回看"}
            </button>
            <button className="btn sm" disabled={locked && !playing} onClick={() => retake(0)}>
              重录本段
            </button>
            {reviewing && (
              <>
                <button
                  className="btn sm"
                  disabled={(locked && !playing) || elapsed <= 0 || elapsed >= length}
                  onClick={() => retake(elapsed)}
                >
                  从这里重录
                </button>
                <button
                  className="btn sm gh"
                  disabled={locked || elapsed > trim[1] - 200}
                  onClick={() => range([elapsed, trim[1]])}
                >
                  设为起点
                </button>
                <button
                  className="btn sm gh"
                  disabled={locked || elapsed < trim[0] + 200}
                  onClick={() => range([trim[0], elapsed])}
                >
                  设为终点
                </button>
                {(trim[0] !== 0 || trim[1] !== length) && (
                  <button
                    className="btn sm"
                    disabled={locked || trim[1] - trim[0] < 200 || trim[1] > length || trim[0] < 0}
                    onClick={apply}
                  >
                    应用裁剪
                  </button>
                )}
              </>
            )}
          </>
        )}
        {scene.previous && !active && (
          <button
            className="btn sm"
            disabled={locked}
            onClick={() => patch({ take: scene.previous, previous: take })}
          >
            恢复上一版
          </button>
        )}
        <div className="rec-row rec-end">
          {total > 0 && !reviewing && !active && <span className="rec-note rec-tip">点击播放 · 拖动定位</span>}
          <button
            className="btn sm gh"
            disabled={locked}
            onClick={() => {
              const next = { id: crypto.randomUUID(), title: "", script: "" };
              change({ scenes: [...project.scenes, next], current: next.id });
            }}
          >
            ＋ 添加段落
          </button>
          <div className="rec-more" ref={actions}>
            {take && !active && (
              <button
                className="btn sm"
                aria-expanded={more === "tracks"}
                disabled={locked}
                onClick={() => menu(more === "tracks" ? null : "tracks")}
              >
                分轨素材
              </button>
            )}
            {more === "tracks" && take && (
              <div className="rec-menu rec-files" role="group" aria-label="导出本段原始分轨">
                <div className="rec-row">
                  <h3>第 {index + 1} 段 · 原始分轨</h3>
                  <button className="btn sm gh rec-end" onClick={() => menu(null)}>
                    关闭
                  </button>
                </div>
                <span className="rec-note">每路单独保存。保留原始画面或声音，可能含时间裁剪及局部重录前的内容。</span>
                {take.clips.map((c, n) => (
                  <div className="rec-files-list" key={c.id}>
                    <strong>
                      素材 {n + 1} · 使用 {clock(c.from, true)} – {clock(c.to, true)}
                    </strong>
                    {c.sources.map((k) => (
                      <button
                        className="btn gh"
                        key={k}
                        disabled={locked}
                        onClick={() => {
                          source(n, k);
                        }}
                      >
                        <span>{titleOf(k, c.names || {})}</span>
                        <span>保存</span>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
            <button
              className="btn sm"
              aria-expanded={more === "other"}
              disabled={locked}
              onClick={() => menu(more === "other" ? null : "other")}
            >
              段落操作
            </button>
            {more === "other" && (
              <div className="rec-menu" role="group" aria-label="当前段落操作" onClick={() => menu(null)}>
                {take && (
                  <button className="btn gh" onClick={exportOne}>
                    导出本段
                  </button>
                )}
                <button className="btn gh" disabled={!index} onClick={() => move(-1)}>
                  前移
                </button>
                <button className="btn gh" disabled={index === rows.length - 1} onClick={() => move(1)}>
                  后移
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="rec-strip">
        {rows.map((r) => {
          const size = r.end - r.start;
          const here = r.scene === scene;
          const head = here && reviewing && size > 0;
          const preview = hover?.id === r.scene.id ? hover.ratio : undefined;
          let offset = 0;
          const marks = r.scene.take?.clips.flatMap((c) => {
            const base = offset;
            offset += duration([c]);
            return c.marks.filter((t) => t >= c.from && t < c.to).map((t) => base + t - c.from);
          });
          const canDelete = !!(size || rows.length > 1 || r.scene.title || r.scene.script);
          return (
            <div
              className="rec-piece"
              key={r.scene.id}
              ref={here ? current : undefined}
              style={{ flexGrow: total ? (size / total) * rows.length : 1 }}
            >
              <button
                data-row={r.scene.id}
                aria-current={here ? "step" : undefined}
                aria-label={
                  r.title +
                  " · " +
                  (size ? clock(r.start, true) + " 至 " + clock(r.end, true) + "，点击播放，拖动定位" : "待录制")
                }
                disabled={locked && !(playing && size)}
                className={"rec-segment" + (size ? " has-take" : "")}
                onPointerDown={(e) => {
                  if (!size || e.button !== 0) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  drag.current = { x: e.clientX, moved: false };
                }}
                onPointerMove={(e) => {
                  if (!size) return;
                  const value = ratio(e);
                  point({ id: r.scene.id, ratio: value });
                  const state = drag.current;
                  if (
                    state &&
                    e.currentTarget.hasPointerCapture(e.pointerId) &&
                    (state.moved || Math.abs(e.clientX - state.x) > 3)
                  ) {
                    state.moved = true;
                    jump(r.scene, size * value, false);
                  }
                }}
                onPointerUp={(e) => {
                  if (!size || !drag.current) return;
                  const start = !drag.current.moved;
                  drag.current = null;
                  point(undefined);
                  jump(r.scene, size * ratio(e), start);
                }}
                onPointerCancel={() => {
                  drag.current = null;
                  point(undefined);
                }}
                onPointerLeave={() => point(undefined)}
                onClick={(e) => {
                  if (!size) change({ current: r.scene.id });
                  else if (!e.detail) {
                    if (here && playing) pause();
                    else jump(r.scene, head && cursor < size ? cursor : 0, true);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Delete" && canDelete) {
                    e.preventDefault();
                    requestDelete(r.scene);
                    return;
                  }
                  if (!size || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const delta = (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1000 : 100);
                  jump(r.scene, e.key === "Home" ? 0 : e.key === "End" ? size : (head ? cursor : 0) + delta, false);
                }}
              >
                <strong>
                  {String(r.index + 1).padStart(2, "0")}　{r.title}
                </strong>
                <div>
                  {active && here
                    ? "录制中 · " + clock(position, true)
                    : size
                      ? clock(r.start, true) + " – " + clock(r.end, true)
                      : "待录制"}
                </div>
                <span className="rec-rail">
                  {head && (
                    <span
                      className="rec-range"
                      style={{ left: (trim[0] / size) * 100 + "%", width: ((trim[1] - trim[0]) / size) * 100 + "%" }}
                    />
                  )}
                  {marks?.map((m, i) => (
                    <i key={i} title={"标记 " + clock(m, true)} style={{ left: (m / size) * 100 + "%" }} />
                  ))}
                </span>
                {head && <span className="rec-head" style={{ left: clamp(cursor / size) * 100 + "%" }} />}
                {preview !== undefined && (
                  <span className="rec-hover" style={{ left: preview * 100 + "%" }}>
                    <span style={{ transform: "translateX(" + -preview * 100 + "%)" }}>
                      {clock(r.start + size * preview, true)}
                    </span>
                  </span>
                )}
              </button>
              {canDelete && (
                <button
                  className="btn sm gh rec-remove"
                  disabled={locked && !playing}
                  aria-label={"删除第" + (r.index + 1) + "段 " + r.title}
                  onClick={() => requestDelete(r.scene)}
                >
                  删除
                </button>
              )}
            </div>
          );
        })}
      </div>
      {target && <DeleteScene row={target} locked={locked} dismiss={() => selectDelete(undefined)} remove={remove} />}
    </section>
  );
}
function DeleteScene({
  row,
  locked,
  dismiss,
  remove,
}: {
  row: ReturnType<typeof timeline>[number];
  locked: boolean;
  dismiss: () => void;
  remove: Props["remove"];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [keep, setKeep] = useState(false);
  const [pending, wait] = useState(false);
  const [error, warn] = useState(false);
  const hasMedia = !!row.scene.take;
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  async function confirm() {
    if (pending || locked) return;
    wait(true);
    try {
      await remove(row.scene, keep);
      dismiss();
    } catch {
      wait(false);
      warn(true);
    }
  }
  return (
    <dialog
      className="rec-confirm"
      ref={dialog}
      aria-labelledby="rec-delete-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!pending) dismiss();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <h2 id="rec-delete-title">删除第 {row.index + 1} 段？</h2>
      <strong>
        {row.title} · {hasMedia ? clock(row.end - row.start, true) : "待录制"}
      </strong>
      <div className="rec-note">
        {hasMedia ? "将删除本段录制、分轨和历史版本。已导出的文件不受影响。" : "将删除这段大纲和提词。"}
        此操作无法撤销。
      </div>
      {hasMedia && (row.scene.title || row.scene.script) && (
        <label className="rec-row">
          <input type="checkbox" checked={keep} disabled={pending} onChange={(e) => setKeep(e.target.checked)} />
          保留标题和提词，稍后重录
        </label>
      )}
      {error && <div role="alert">删除未完成，原段落已保留。请重试。</div>}
      <div className="rec-row rec-end">
        <button type="button" className="btn" disabled={pending} autoFocus onClick={dismiss}>
          取消
        </button>
        <button type="button" className="btn rec-danger" disabled={pending || locked} onClick={() => void confirm()}>
          {pending ? "正在删除…" : "确认删除"}
        </button>
      </div>
    </dialog>
  );
}
