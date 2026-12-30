import { useEffect, useRef, useState, type RefObject, type PointerEvent } from "react";
import { FramePicker } from "./PhoneFrame";
import { clamp, draw, type Frames } from "./drawing";
import {
  program,
  canvasSize,
  view,
  titleOf,
  type Titles,
  setView,
  type Picture,
  type Ink,
  type Mix,
  type Point,
  type Quality,
  type Rect,
  type Tool,
} from "./model";

function position(e: PointerEvent<HTMLCanvasElement>): Point {
  const box = e.currentTarget.getBoundingClientRect();
  // The director may zoom through the blank margins of the output canvas.
  const ratio = e.currentTarget.width / e.currentTarget.height;
  const w = Math.max(box.width, box.height * ratio),
    h = Math.max(box.height, box.width / ratio);
  return {
    x: clamp(0.5 + (e.clientX - box.left - box.width / 2) / w),
    y: clamp(0.5 + (e.clientY - box.top - box.height / 2) / h),
  };
}
const tools: Record<Tool, string> = {
  画笔: "M4 16 3 21l5-1L21 7l-4-4Zm10-9 4 4",
  箭头: "M4 20 20 4M7 4h13v13",
  方框: "M3 5h18v14H3Z",
  文字: "M4 7V4h16v3m-8-3v16m-4 0h8",
  激光笔: "M3 18 12 9l3 3-9 9ZM17 7l4-4m-2 7h3M14 5V2",
  放大镜: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6M7 10h6m-3-3v6",
};
export function Glyph({ path, size = 18 }: { path: string; size?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}

type Props = {
  focus?: Picture;
  focusLayer: (key?: Picture) => void;
  monitorOnly: boolean;
  aspect?: number;
  canEdit: boolean;
  names: Titles;
  canvas: RefObject<HTMLCanvasElement | null>;
  frames: Frames;
  quality: Quality;
  mix: Mix;
  update: (patch: Partial<Mix>) => void;
  ink: Ink[];
  elapsed: () => number;
  review: boolean;
  playing: boolean;
  busy: boolean;
  recording: boolean;
  safe: boolean;
  sharing: boolean;
  share: (region: boolean) => void;
};

export function Stage(p: Props) {
  const { canvas, frames, quality: q, ink, playing } = p;
  const output = canvasSize(q);
  const aspect = p.aspect ?? output.aspect;
  const [tool, choose] = useState<Tool>();
  const [color, paint] = useState("");
  const [text, edit] = useState("");
  const [textPoint, place] = useState<Point>();
  const drag = useRef<
    { point: Point; overlay?: Picture; rect?: Rect; item?: Ink; corner?: number; initial?: Mix } | undefined
  >(undefined);
  const eject = useRef<HTMLButtonElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const layers = program(p.mix, Object.keys(frames) as Picture[]);
  const main = layers[0];
  const selected = p.focus && layers.includes(p.focus) ? p.focus : main;
  const arrange = !p.monitorOnly && p.canEdit && !tool && !playing && !!selected;
  const removable = arrange && selected !== main;
  function removeLayer() {
    if (!removable) return;
    drag.current = undefined;
    p.update({ pip: p.mix.pip.filter((k) => k !== selected) });
    p.focusLayer(main);
    canvas.current?.focus({ preventScroll: true });
  }
  const boxes = useRef<ReturnType<typeof draw>>({});
  const live = Object.keys(frames).length > 0;
  const [, refresh] = useState(0);
  const changed = () => refresh((n) => n + 1);
  const latest = useRef(p);
  latest.current = p;
  useEffect(() => {
    if (playing || !live) return;
    function tick() {
      const props = latest.current;
      if (!canvas.current || props.playing) return;
      boxes.current = draw(canvas.current, props.frames, props.mix, props.ink, props.elapsed());
      const layer = outline.current;
      const box = layer && boxes.current[layer.dataset.key as Picture];
      if (layer && box) {
        if (eject.current) {
          // Keep the action outside the picture and away from all four resize handles.
          const top = box.y * 100 + "%",
            bottom = (box.y + box.h) * 100 + "%";
          Object.assign(eject.current.style, {
            left: "clamp(1px, calc(" + (box.x + box.w) * 100 + "% - 43px), 100% - 27px)",
            top:
              box.y + box.h / 2 >= 0.5
                ? "max(1px, calc(" + top + " - 32px))"
                : "min(calc(100% - 27px), calc(" + bottom + " + 6px))",
            visibility: "visible",
          });
        }
        Object.assign(layer.style, {
          left: box.x * 100 + "%",
          top: box.y * 100 + "%",
          width: box.w * 100 + "%",
          height: box.h * 100 + "%",
          visibility: "visible",
        });
      }
    }
    tick();
    const id = setInterval(tick, 1000 / q.fps);
    return () => clearInterval(id);
  }, [canvas, playing, live, q.fps, output.width, output.height]);
  useEffect(() => {
    if (p.focus && p.focus !== main && layers.includes(p.focus)) choose(undefined);
  }, [p.focus]);
  useEffect(() => {
    place(undefined);
    drag.current = undefined;
  }, [playing, ink]);
  useEffect(() => {
    if (p.review) choose(undefined);
  }, [p.review]);

  function down(e: PointerEvent<HTMLCanvasElement>) {
    if (playing || !live) return;
    const point = position(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!tool) {
      if (!arrange) return;
      e.currentTarget.focus({ preventScroll: true });
      for (const overlay of (Object.keys(boxes.current) as Picture[]).reverse()) {
        const r = boxes.current[overlay];
        if (r && point.x >= r.x && point.y >= r.y && point.x <= r.x + r.w && point.y <= r.y + r.h) {
          p.focusLayer(overlay);
          drag.current = { point, overlay, rect: r, initial: p.mix };
          return;
        }
      }
      return;
    }
    if (p.review) return;
    if (tool === "文字") {
      edit("");
      place(point);
      return;
    }
    const item: Ink = {
      tool,
      color: color || getComputedStyle(e.currentTarget).getPropertyValue("--rec-ink").trim(),
      points: [{ ...point, at: p.elapsed() }],
    };
    ink.push(item);
    changed();
    drag.current = { point, item };
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    const d = drag.current;
    if (!d) return;
    const pos = position(e);
    if (d.overlay && d.rect) {
      const r = d.rect;
      const dx = pos.x - d.point.x,
        dy = pos.y - d.point.y;
      let { x, y, w, h } = r;
      if (d.corner !== undefined) {
        const left = d.corner % 2 === 0,
          top = d.corner < 2;
        // Keep the opposite corner stationary and preserve the displayed aspect.
        const anchorX = left ? x + w : x,
          anchorY = top ? y + h : y;
        // The canvas is a viewport. Let the layer grow beyond it and rely on
        // the canvas clip to hide the overflow.
        const limit = 3 / Math.max(w, h);
        const ratio = canvas.current!.width / canvas.current!.height;
        const projected =
          ((left ? -dx : dx) * w * ratio * ratio + (top ? -dy : dy) * h) / (w * w * ratio * ratio + h * h);
        const factor = Math.min(limit, Math.max(0.08 / Math.max(w, h), 1 + projected));
        w *= factor;
        h *= factor;
        x = left ? anchorX - w : anchorX;
        y = top ? anchorY - h : anchorY;
      } else {
        x += dx;
        y += dy;
      }
      const relative = {
        x: Math.abs(1 - w) < 0.00001 ? 0.5 : clamp(x / (1 - w)),
        y: Math.abs(1 - h) < 0.00001 ? 0.5 : clamp(y / (1 - h)),
      };
      const size = Math.max(w, h);
      p.update(
        setView(
          p.mix,
          d.overlay,
          d.overlay === main ? { size, mainPos: relative } : { freeSize: size, pos: relative },
        ),
      );
    } else if (d.item) d.item.points.push({ ...pos, at: p.elapsed() });
  }
  function resize(e: PointerEvent<HTMLButtonElement>, corner: number) {
    const rect = boxes.current[selected],
      el = canvas.current;
    if (!el || !rect) return;
    const box = el.getBoundingClientRect();
    e.preventDefault();
    el.focus({ preventScroll: true });
    el.setPointerCapture(e.pointerId);
    drag.current = {
      overlay: selected,
      rect,
      corner,
      point: { x: clamp((e.clientX - box.left) / box.width), y: clamp((e.clientY - box.top) / box.height) },
      initial: p.mix,
    };
  }
  function reset() {
    p.update(
      setView(
        p.mix,
        selected,
        selected === main
          ? { size: undefined, mainPos: undefined }
          : { freeSize: undefined, scale: 0.29, pos: undefined },
      ),
    );
  }
  function cancel() {
    const initial = drag.current?.initial;
    if (initial) p.update({ views: initial.views });
    end();
  }
  function end() {
    const item = drag.current?.item;
    if (item && (item.tool === "激光笔" || item.tool === "放大镜")) {
      if (p.recording) item.until = p.elapsed() + 180;
      else if (ink.includes(item)) ink.splice(ink.indexOf(item), 1);
      changed();
    }
    drag.current = undefined;
  }
  function clear(all: boolean) {
    place(undefined);
    drag.current = undefined;
    if (!all) ink.pop();
    else if (p.recording) {
      // Clear from this frame onwards. Earlier frames remain editable in review.
      const now = p.elapsed();
      for (const item of ink) item.until = Math.min(item.until ?? Infinity, now);
    } else ink.length = 0;
    changed();
  }
  useEffect(() => {
    if (playing || !live) return;
    function key(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        (e.target as HTMLElement)?.closest("dialog,input,textarea,select,[contenteditable]")
      )
        return;
      if (e.key === "Escape") {
        if (drag.current?.overlay) cancel();
        choose(undefined);
        place(undefined);
      }
      if (p.review) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.code === "KeyZ" && ink.length) {
        e.preventDefault();
        clear(false);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  function icon(label: string, path: string, action: () => void, active?: boolean) {
    return (
      <button
        type="button"
        key={label}
        className="rec-icon"
        title={label}
        aria-label={label}
        aria-pressed={active}
        onClick={action}
      >
        <Glyph path={path} />
      </button>
    );
  }
  return (
    <div className="rec-stage">
      <div className="rec-monitor">
        <div
          className="rec-view"
          style={{ aspectRatio: aspect, width: "min(100cqw, calc(100cqh * " + aspect + "))" }}
          data-native={p.aspect !== undefined || output.aspect !== 16 / 9 ? "true" : undefined}
          onKeyDown={(e) => {
            if (
              removable &&
              !e.repeat &&
              !e.nativeEvent.isComposing &&
              !e.metaKey &&
              !e.altKey &&
              !e.ctrlKey &&
              !e.shiftKey &&
              (e.key === "Delete" || e.key === "Backspace") &&
              !(e.target as HTMLElement).closest("input,textarea,[contenteditable]")
            ) {
              e.preventDefault();
              e.stopPropagation();
              removeLayer();
            }
          }}
          data-safe={(p.safe && (live || playing)) || undefined}
        >
          <canvas
            ref={canvas}
            width={output.width}
            height={output.height}
            tabIndex={arrange ? 0 : -1}
            aria-label="成片预览"
            style={{
              objectFit: p.aspect ? "cover" : undefined,
              cursor: tool ? "crosshair" : arrange ? "move" : "default",
            }}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={cancel}
            onLostPointerCapture={end}
          />
          {arrange && (
            <div
              className="rec-layer"
              data-key={selected}
              key={selected}
              ref={outline}
              role="group"
              aria-label={"画布图层" + titleOf(selected, p.names)}
            >
              {["左上", "右上", "左下", "右下"].map((corner, i) => (
                <button
                  type="button"
                  key={corner}
                  aria-label={corner + "缩放" + titleOf(selected, p.names)}
                  title="拖动缩放 · 双击复位"
                  onDoubleClick={reset}
                  onPointerDown={(e) => resize(e, i)}
                />
              ))}
            </div>
          )}
          {removable && (
            <button
              type="button"
              ref={eject}
              key={"remove" + selected}
              className="rec-eject"
              title="移出画布 · Delete · 保留分轨"
              aria-label={"从画布移除" + titleOf(selected, p.names)}
              onClick={removeLayer}
            >
              <Glyph size={16} path="M6 6l12 12M18 6 6 18" />
            </button>
          )}
          {textPoint && (
            <form
              className="rec-text rec-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim())
                  ink.push({
                    tool: "文字",
                    text,
                    color: color || getComputedStyle(e.currentTarget).getPropertyValue("--rec-ink").trim(),
                    points: [{ ...textPoint, at: p.elapsed() }],
                  });
                changed();
                place(undefined);
              }}
            >
              <input
                autoFocus
                aria-label="标注文字"
                value={text}
                onChange={(e) => edit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") place(undefined);
                }}
              />
              <button className="btn pri">添加</button>
              <button type="button" className="btn" onClick={() => place(undefined)}>
                取消
              </button>
            </form>
          )}
        </div>
        {!playing && !live && p.review && (
          <div className="rec-loading" role="status">
            正在定位画面…
          </div>
        )}
        {!playing && !live && !p.review && (
          <div className="rec-empty">
            <strong>{p.sharing ? "第 1 步 · 在系统弹窗中选择共享画面" : "选择要录制的画面"}</strong>
            <div className="rec-pick">
              <button disabled={p.busy} onClick={() => p.share(false)}>
                <Glyph path="M2 4h20v13H2ZM8 21h8m-4-4v4" size={26} />
                <b>选择屏幕或窗口</b>
                <span>录制整个屏幕或单个窗口</span>
              </button>
              <button disabled={p.busy} onClick={() => p.share(true)}>
                <Glyph path="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5M8 8h8v8H8Z" size={26} />
                <b>框选区域</b>
                <span>先选屏幕，再拖动框选</span>
              </button>
            </div>
            <span>也可从「录制来源」开启手机摄像头或投屏</span>
          </div>
        )}
      </div>
      {!p.monitorOnly && live && !playing && (
        <div className="rec-arrange" style={{ visibility: arrange ? "visible" : "hidden" }}>
          <strong>{titleOf(selected, p.names)}</strong>
          {selected?.startsWith("phone") ? (
            <FramePicker
              value={view(p.mix, selected).phoneFrame}
              change={(phoneFrame) => p.update(setView(p.mix, selected, { phoneFrame }))}
            />
          ) : (
            <span>拖动画面移动 · 拖四角缩放</span>
          )}
          <button className="btn sm gh" type="button" onClick={reset}>
            位置复位
          </button>
          {removable && (
            <button
              type="button"
              className="btn sm rec-remove-layer"
              onClick={removeLayer}
              title="移出画布 · Delete · 保留分轨"
            >
              移出画布
            </button>
          )}
        </div>
      )}
      {p.review || !live ? null : (
        <fieldset className="rec-tools" disabled={playing || !live} aria-label="画面标注">
          {icon(
            "移动和缩放画面",
            "M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3",
            () => choose(undefined),
            !tool,
          )}
          {(Object.keys(tools) as Tool[]).map((t) =>
            icon(t, tools[t], () => choose(t === tool ? undefined : t), tool === t),
          )}
          <input
            aria-label="标注颜色"
            title="标注颜色"
            type="color"
            ref={(node) => {
              if (node && !color) node.value = getComputedStyle(node).getPropertyValue("--rec-ink").trim();
            }}
            onChange={(e) => paint(e.target.value)}
          />
          <button
            type="button"
            className="btn sm gh"
            disabled={!ink.length}
            title="删除最后一条标注 · Ctrl + Z"
            onClick={() => clear(false)}
          >
            撤销标注
          </button>
          <button
            type="button"
            className="btn sm gh"
            disabled={!ink.some((item) => item.until === undefined)}
            title="清除当前画面上的全部标注"
            onClick={() => clear(true)}
          >
            清空画面
          </button>
        </fieldset>
      )}
    </div>
  );
}
