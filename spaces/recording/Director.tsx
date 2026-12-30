import {
  useEffect,
  useRef,
  useState,
  type RefObject,
  type ReactElement,
  type PointerEvent as ReactPointer,
} from "react";
import { dimensions, fit, type Frames } from "./drawing";
import { FramePicker } from "./PhoneFrame";
import { Glyph } from "./Stage";
import {
  program,
  view,
  setView,
  titleOf,
  type Point,
  type Picture,
  type Titles,
  type Mix,
  type Shape,
} from "./model";

type Selection = {
  selected: Picture[];
  toggleRecording: (key: Picture) => void;
  selectionLocked: boolean;
  recording: boolean;
};
function RecordChoice({
  source,
  name,
  selected,
  selectionLocked,
  toggleRecording,
  recording,
}: Selection & { source: Picture; name: string }) {
  const on = selected.includes(source);
  return (
    <label className="rec-choose" data-on={on}>
      <input
        type="checkbox"
        checked={on}
        aria-label={"录制" + name}
        disabled={selectionLocked}
        onChange={() => toggleRecording(source)}
      />
      {on ? (recording ? "录制中" : "录制") : "仅监看"}
    </label>
  );
}
type Props = Selection & {
  focus?: Picture;
  focusLayer: (key?: Picture) => void;
  keys: Picture[];
  names: Titles;
  mix: Mix;
  update: (patch: Partial<Mix>) => void;
  locked: boolean;
  compact: boolean;
  review: boolean;
  monitoring: boolean;
  setMonitoring: (monitor: boolean) => void;
};

export function Director(props: Props) {
  const { keys, names, mix, update, locked, compact, review, monitoring, setMonitoring } = props;
  const { focus: focused, focusLayer: focus } = props;
  const [open, show] = useState(false);
  const options = useRef<HTMLDivElement>(null);
  const active = program(mix, keys);
  const main = active[0];
  const key =
    focused && keys.includes(focused)
      ? focused
      : (active[1] ?? keys.find((k) => k !== main && k.startsWith("camera")) ?? keys.find((k) => k !== main) ?? main);
  const multi = keys.length > 1;
  const live = monitoring && multi;

  const change = (k: Picture) => {
    if (locked || k === main) return;
    if (!monitoring && !review) {
      focus(k);
      update({ main: k, pip: mix.pip.map((id) => (id === k ? main : id)).filter((id) => id !== k) });
    } else update({ main: k });
  };
  useEffect(() => {
    function press(e: KeyboardEvent) {
      if (e.key === "Escape") show(false);
      if (
        !live ||
        locked ||
        e.isComposing ||
        e.repeat ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        (e.target as HTMLElement)?.closest("input,textarea,select,[contenteditable]")
      )
        return;
      const id = keys[Number(e.key) - 1];
      if (id) {
        e.preventDefault();
        change(id);
      }
    }
    function outside(e: Event) {
      if (options.current && !options.current.contains(e.target as Node)) show(false);
    }
    window.addEventListener("keydown", press);
    window.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("keydown", press);
      window.removeEventListener("pointerdown", outside);
    };
  });
  const styleable = !!key;
  const v = view(mix, key);
  const small = multi && key !== main;
  const size = small ? Math.round((v.freeSize ?? v.scale) * 100) : Math.round((v.size ?? 1) * 100);
  return (
    <div className="rec-director">
      {!compact && (
        <div className="rec-row">
          {!review && (
            <div className="rec-layout" role="group" aria-label="录制模式">
              <button
                type="button"
                disabled={props.selectionLocked && !props.recording}
                aria-pressed={!monitoring}
                onClick={() => setMonitoring(false)}
                title="把选中的小窗叠在主画面里"
              >
                <Glyph size={16} path="M3 4h18v16H3ZM12 12h6v5h-6Z" />
                画中画
              </button>
              <button
                type="button"
                disabled={props.selectionLocked && !props.recording}
                aria-pressed={monitoring}
                onClick={() => setMonitoring(true)}
                title="同时监看各路视频，分别勾选要录制的画面"
              >
                <Glyph size={16} path="M3 4h18v16H3ZM15 4v16m0-8h6" />
                导播模式
              </button>
            </div>
          )}
          {(multi || (monitoring && main)) && (
            <select
              aria-label="选择主画面"
              className="rec-main-select"
              disabled={locked}
              value={main}
              onChange={(e) => change(e.target.value as Picture)}
            >
              {keys.map((k) => (
                <option key={k} value={k}>
                  {review ? "成片" : "主画面"} · {titleOf(k, names)}
                </option>
              ))}
            </select>
          )}
          {monitoring && main && main !== "desktop" && (
            <Direction mix={mix} source={main} update={update} locked={locked} />
          )}
          {monitoring && main?.startsWith("phone") && (
            <FramePicker
              value={view(mix, main).phoneFrame}
              disabled={locked}
              change={(phoneFrame) => update(setView(mix, main, { phoneFrame }))}
            />
          )}
          {monitoring && main && <RecordChoice {...props} source={main} name={titleOf(main, names)} />}
          {styleable && !monitoring && (
            <div className="rec-window-settings rec-end" ref={options}>
              <button className="btn sm" aria-expanded={open} disabled={locked} onClick={() => show(!open)}>
                窗口样式
              </button>
              {open && !locked && (
                <div className="rec-window-box" role="group" aria-label="窗口样式设置">
                  <div className="rec-row">
                    <h3>窗口样式</h3>
                    <button className="btn sm gh rec-end" onClick={() => show(false)}>
                      完成
                    </button>
                  </div>
                  <select aria-label="调整哪个窗口" value={key} onChange={(e) => focus(e.target.value as Picture)}>
                    {keys.map((k) => (
                      <option key={k} value={k}>
                        {titleOf(k, names)}
                        {k === main ? " · 主画面" : mix.pip.includes(k) ? " · 画中画" : ""}
                      </option>
                    ))}
                  </select>
                  {small && (
                    <label className="rec-row">
                      <input
                        type="checkbox"
                        checked={mix.pip.includes(key)}
                        onChange={(e) =>
                          update({ pip: e.target.checked ? [...mix.pip, key] : mix.pip.filter((k) => k !== key) })
                        }
                      />
                      作为画中画加入成片
                    </label>
                  )}
                  {key.startsWith("phone") && (
                    <FramePicker
                      value={v.phoneFrame}
                      change={(phoneFrame) => update(setView(mix, key, { phoneFrame }))}
                    />
                  )}
                  {multi && !small && <div className="rec-note">主画面保留原比例，可拖动四角缩放。</div>}
                  <label className="rec-row">
                    形状
                    <select
                      disabled={(multi && !small) || !!v.phoneFrame}
                      aria-label="窗口形状"
                      value={v.phoneFrame ? "原比例" : v.shape}
                      onChange={(e) => update(setView(mix, key, { shape: e.target.value as Shape }))}
                    >
                      {["原比例", "圆角", "圆形", "方形", "竖屏", "横屏"].map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                  <label className="rec-row">
                    大小
                    <input
                      aria-label="窗口大小"
                      type="range"
                      min={8}
                      max={100}
                      value={size}
                      onChange={(e) =>
                        update(
                          setView(
                            mix,
                            key,
                            small ? { freeSize: +e.target.value / 100 } : { size: +e.target.value / 100 },
                          ),
                        )
                      }
                    />
                    {size}%
                  </label>
                  {small && (
                    <div className="rec-row">
                      {["左上", "右上", "左下", "右下"].map((s, i) => (
                        <button
                          key={s}
                          className="btn sm"
                          onClick={() =>
                            update(setView(mix, key, { pos: { x: i % 2 ? 0.97 : 0.03, y: i > 1 ? 0.95 : 0.05 } }))
                          }
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="rec-row">
                    <button
                      className="btn sm"
                      aria-pressed={v.mirror}
                      onClick={() => update(setView(mix, key, { mirror: !v.mirror }))}
                    >
                      镜像
                    </button>
                    <Direction mix={mix} source={key} update={update} locked={locked} review={review} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {!compact && monitoring && (
        <div className="rec-note rec-invite">
          {!main
            ? "开启电脑或手机画面，勾选要同时录制的视频源"
            : !props.selected.length
              ? "请勾选至少一路画面，未勾选的画面仅供监看"
              : props.recording
                ? "切换主画面不影响录制 · 暂停后可调整选录来源"
                : "切换主画面只影响监看 · " +
                  (props.selected.length > 1
                    ? "各路分别保存，成片默认使用" + titleOf(props.selected[0], names)
                    : "勾选的画面将被录制")}
        </div>
      )}
      {compact && live && (
        <div className="rec-switch" role="group" aria-label="切换主画面">
          <strong>主画面</strong>
          {keys.map((k, i) => (
            <button
              type="button"
              key={k}
              title={"切换到" + titleOf(k, names)}
              disabled={locked}
              aria-pressed={main === k}
              onClick={() => change(k)}
            >
              <kbd>{i + 1}</kbd>
              <span>{titleOf(k, names)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Direction({
  mix,
  source,
  update,
  locked,
  review,
}: Pick<Props, "mix" | "update" | "locked"> & { source: Picture; review?: boolean }) {
  const v = view(mix, source);
  return (
    <div className="rec-direction">
      <button
        type="button"
        className="btn sm"
        disabled={locked}
        title="顺时针旋转 90° 并固定方向"
        onClick={() => update(setView(mix, source, { manual: true, turn: (v.turn + 90) % 360 }))}
      >
        旋转 {v.turn}°
      </button>
      {source !== "desktop" && (
        <button
          type="button"
          className="btn sm"
          disabled={locked}
          aria-pressed={!v.manual}
          title={review ? "恢复录制时的方向" : "跟随手机方向"}
          onClick={() => update(setView(mix, source, { manual: false, turn: v.automatic ?? 0 }))}
        >
          {review ? "原方向" : "自动"}
        </button>
      )}
    </div>
  );
}

function Splitter({
  label,
  vertical = true,
  ratio,
  change,
  reset,
  min = 0.15,
  max = 0.85,
}: {
  label: string;
  vertical?: boolean;
  ratio: number;
  change: (v: number) => void;
  reset: () => void;
  min?: number;
  max?: number;
}) {
  const drag = useRef<{ origin: number; size: number; value: number } | undefined>(undefined);
  const apply = (value: number) => change(Math.min(max, Math.max(min, value)));
  return (
    <div
      className="rec-splitter"
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      title={label + " · 双击自动适配"}
      aria-valuemin={Math.round(min * 100)}
      aria-valuemax={Math.round(max * 100)}
      aria-valuenow={Math.round(ratio * 100)}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        if (e.key === "Home") reset();
        else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key))
          apply(ratio + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -0.04 : 0.04));
        else return;
        e.preventDefault();
      }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const parent = e.currentTarget.parentElement!;
        drag.current = {
          origin: vertical ? e.clientX : e.clientY,
          size: vertical ? parent.clientWidth : parent.clientHeight,
          value: ratio,
        };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        apply(d.value + ((vertical ? e.clientX : e.clientY) - d.origin) / d.size);
      }}
      onLostPointerCapture={() => (drag.current = undefined)}
    />
  );
}

// Use pointer capture instead of native file drag-and-drop in WebView2.
function useSourceDrag(canvas: RefObject<HTMLCanvasElement | null>, drop: (key: Picture, p: Point) => void) {
  const drag = useRef<{ x: number; y: number; key: Picture; moving: boolean } | undefined>(undefined);
  const suppress = useRef(false);
  const [ghost, show] = useState<{ x: number; y: number; key: Picture } | undefined>();
  function finish() {
    drag.current = undefined;
    show(undefined);
    canvas.current?.closest(".rec-view")?.removeAttribute("data-drop");
  }
  useEffect(() => {
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") finish();
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, []);
  function point(e: ReactPointer) {
    const b = canvas.current?.getBoundingClientRect();
    if (!b || e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) return;
    return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
  }
  function handlers(key: Picture, allow: boolean) {
    return {
      onPointerDown(e: ReactPointer<HTMLButtonElement>) {
        suppress.current = false;
        if (!allow || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { key, x: e.clientX, y: e.clientY, moving: false };
      },
      onPointerMove(e: ReactPointer) {
        const d = drag.current;
        if (!d || (!d.moving && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6)) return;
        suppress.current = d.moving = true;
        show({ key: d.key, x: e.clientX, y: e.clientY });
        canvas.current?.closest(".rec-view")?.toggleAttribute("data-drop", !!point(e));
      },
      onPointerUp(e: ReactPointer) {
        const d = drag.current,
          pos = point(e);
        finish();
        if (d?.moving && pos) drop(d.key, pos);
      },
      onLostPointerCapture: finish,
    };
  }
  return { ghost, handlers, suppress };
}

type MonitorProps = Pick<Props, "keys" | "names" | "mix" | "update" | "locked" | "monitoring" | "focusLayer"> &
  Selection & {
    frames: () => Frames;
    ratio: (key: Picture) => number;
    split?: number;
    setSplit: (n?: number) => void;
    canvas: RefObject<HTMLCanvasElement | null>;
    drop: (key: Picture, p: Point) => void;
    readOnly?: boolean;
  };
export function Monitors({
  keys,
  names,
  mix,
  update,
  locked,
  frames,
  monitoring,
  ratio,
  split,
  setSplit,
  canvas,
  drop,
  focusLayer,
  readOnly = false,
  ...selection
}: MonitorProps) {
  const active = program(mix, keys);
  const others = keys.filter((k) => k !== active[0]);
  const latest = useRef({ frames, mix });
  latest.current = { frames, mix };
  const tiles = useRef(new Map<Picture, HTMLCanvasElement>());
  const grid = useRef<HTMLDivElement>(null);
  const [space, resize] = useState({ width: 180, height: 360 });

  const { ghost, handlers, suppress } = useSourceDrag(canvas, drop);
  const canDrop = !readOnly && !locked && (!selection.selectionLocked || selection.recording);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      resize({ width: entry.contentRect.width, height: entry.contentRect.height }),
    );
    observer.observe(grid.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    function paint() {
      const { frames, mix } = latest.current;
      const sources = frames();
      tiles.current.forEach((canvas, key) => {
        const frame = sources[key];
        if (!frame) return;
        const { w, h } = dimensions(frame);
        if (!w || !h) return;
        const { turn, mirror } = view(mix, key);
        const rotated = !!(turn % 180);
        const aspect = rotated ? h / w : w / h;
        const size = fit(aspect, { x: 0, y: 0, w: 800, h: 800 });
        const width = Math.round(size.w),
          height = Math.round(size.h);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        const ctx = canvas.getContext("2d", { alpha: false })!;
        ctx.save();
        ctx.translate(width / 2, height / 2);
        if (mirror) ctx.scale(-1, 1);
        ctx.rotate((turn * Math.PI) / 180);
        ctx.drawImage(
          frame,
          -(rotated ? height : width) / 2,
          -(rotated ? width : height) / 2,
          rotated ? height : width,
          rotated ? width : height,
        );
        ctx.restore();
      });
    }
    paint();
    const timer = setInterval(paint, 1000 / 15);
    return () => clearInterval(timer);
  }, []);
  const portrait = monitoring && ratio(active[0]) < 1;
  const portion = split ?? (portrait ? 0.44 : monitoring ? (others.some((k) => ratio(k) < 1) ? 0.64 : 0.72) : 0.77);
  const count = others.length;
  const { width: w, height: h } = space;
  const columns = Math.max(1, Math.floor((w + 10) / 128));
  return (
    <>
      <Splitter
        label="调整主画面和其他画面大小"
        ratio={portion}
        change={setSplit}
        reset={() => setSplit(undefined)}
        min={0.32}
        max={0.82}
      />
      <div
        className={"rec-feeds " + (monitoring ? "rec-monitors" : "rec-shelf")}
        role="group"
        aria-label={readOnly ? "多路原始素材" : monitoring ? "导播监看" : "画布素材"}
        style={{ width: "clamp(126px," + (100 - portion * 100) + "%,max(126px,100% - 255px))" }}
      >
        <div className="rec-monitor-label">
          {readOnly ? "多路原始素材 · 同时查看" : monitoring ? (canDrop ? "点击切换 · 拖入画中画" : "点击切换") : "拖入画布 · 点击增减"}
        </div>
        <div className="rec-source-grid" ref={grid} style={{ minHeight: Math.ceil(count / columns) * 106 }}>
          <FeedGroup
            width={w}
            height={h}
            items={others.map((k) => {
              const title = titleOf(k, names);
              const added = active.includes(k);
              const toggle = () => {
                if (monitoring) update({ main: k });
                else {
                  update({ pip: added ? mix.pip.filter((id) => id !== k) : [...mix.pip, k] });
                  focusLayer(added ? active[0] : k);
                }
              };
              const tile = (
                <div key={k} className="rec-source-tile">
                  <button
                    type="button"
                    disabled={locked || readOnly}
                    {...handlers(k, canDrop)}
                    aria-label={(readOnly ? "查看" : monitoring ? "监看" : added ? "移出画布" : "加入画布") + title}
                    onClick={(e) => {
                      if (!e.detail || !suppress.current) toggle();
                    }}
                    title={
                      (readOnly ? "查看 " : monitoring ? "切换到" : added ? "移出画布 · " : "加入画布 · ") +
                      title +
                      (canDrop ? " · 可拖入画布" : "")
                    }
                  >
                    <canvas
                      ref={(el) => {
                        if (el) tiles.current.set(k, el);
                        else tiles.current.delete(k);
                      }}
                    />
                    <span className="rec-source-label">
                      <kbd>{keys.indexOf(k) + 1}</kbd>
                      <span>{title}</span>
                    </span>
                    {!monitoring && !readOnly && <span className="rec-layer-status">{added ? "− 移出画布" : "＋ 加入画布"}</span>}
                  </button>
                  {monitoring && !readOnly && <RecordChoice {...selection} source={k} name={title} />}
                </div>
              );
              return { tile, aspect: ratio(k) };
            })}
          />
        </div>
      </div>
      {ghost && (
        <div className="rec-drag-label" style={{ left: ghost.x + 12, top: ghost.y + 12 }}>
          {titleOf(ghost.key, names)} · 松开加入画布
        </div>
      )}
    </>
  );
}

// Every branch is adjustable, including when additional phones are connected.
// Prefer columns for portrait sources and stacks for wide feeds. Budget room
// for each source caption and checkbox before fitting the video.
type Feed = { tile: ReactElement; aspect: number };
function FeedGroup({
  items,
  width,
  height,
  depth = 0,
}: {
  items: Feed[];
  width: number;
  height: number;
  depth?: number;
}) {
  const [custom, adjust] = useState<number>();
  if (items.length === 1) return items[0].tile;
  if (!items.length) return null;
  const n = Math.floor(items.length / 2);
  const groups = [items.slice(0, n), items.slice(n)];
  const pair = items.length === 2;
  const vertical =
    width >= 244 &&
    (pair
      ? width / height > 1.5 || items.some((s) => s.aspect < 1) || height < 214
      : width / height > 1 || height < items.length * 106);
  const weight = ({ aspect }: Feed) => (vertical ? Math.sqrt(aspect) : width / aspect + 58);
  const auto = pair ? weight(items[0]) / (weight(items[0]) + weight(items[1])) : n / items.length;
  const total = Math.max(1, (vertical ? width : height) - 10);
  const limit = Math.min(0.48, (vertical ? 112 : 96) / total);
  const fraction = Math.min(1 - limit, Math.max(limit, custom ?? Math.max(0.33, Math.min(0.67, auto))));
  const sizes = fraction + "fr 10px " + (1 - fraction) + "fr";
  const track = "minmax(0,1fr)";
  function part(index: number, amount: number) {
    return (
      <FeedGroup
        items={groups[index]}
        width={vertical ? amount * total : width}
        height={vertical ? height : amount * total}
        depth={depth + 1}
      />
    );
  }
  return (
    <div
      className="rec-feed-group"
      style={{ gridTemplateColumns: vertical ? sizes : track, gridTemplateRows: vertical ? track : sizes }}
    >
      {part(0, fraction)}
      <Splitter
        vertical={vertical}
        label={depth ? "调整副画面组大小" : "调整副画面大小"}
        ratio={fraction}
        change={adjust}
        reset={() => adjust(undefined)}
        min={limit}
        max={1 - limit}
      />
      {part(1, 1 - fraction)}
    </div>
  );
}
