import { useEffect, useRef, useState, type PointerEvent } from "react";
import { clamp, dimensions, full, type Frame } from "./drawing";
import type { Point, Rect } from "./model";

// The pointer, corners and numeric fields all use the selected source's own
// coordinates, independent of monitor scale, output quality and letterboxing.
export function CropEditor({ source, initial, done }: { source: Frame; initial: Rect; done: (area?: Rect) => void }) {
  const [area, select] = useState<Rect>(initial);
  const [size, resize] = useState(() => dimensions(source));
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ anchor: Point; move?: Rect } | null>(null);
  const selected = area.w < 1 || area.h < 1;
  const valid = selected && area.w * size.w >= 4 && area.h * size.h >= 4;
  const w = Math.round(area.w * size.w),
    h = Math.round(area.h * size.h);
  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d", { alpha: false })!;
    function tick() {
      const current = dimensions(source);
      if (!current.w || !current.h) return;
      if (current.w !== el.width || current.h !== el.height) {
        el.width = current.w;
        el.height = current.h;
        resize(current);
      }
      ctx.drawImage(source, 0, 0);
    }
    tick();
    const timer = setInterval(tick, 100);
    return () => clearInterval(timer);
  }, [source]);

  function point(e: PointerEvent<HTMLDivElement>) {
    const b = e.currentTarget.getBoundingClientRect();
    return { x: clamp((e.clientX - b.left) / b.width), y: clamp((e.clientY - b.top) / b.height) };
  }
  function start(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const handle = (e.target as HTMLElement).dataset.handle;
    if (handle === "move") drag.current = { anchor: point(e), move: area };
    else if (handle)
      drag.current = {
        anchor: {
          x: area.x + (handle.includes("w") ? area.w : 0),
          y: area.y + (handle.includes("n") ? area.h : 0),
        },
      };
    else drag.current = { anchor: point(e) };
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const { anchor: a, move: r } = drag.current;
    const b = point(e);
    if (r)
      select({ ...r, x: Math.min(1 - r.w, clamp(r.x + b.x - a.x)), y: Math.min(1 - r.h, clamp(r.y + b.y - a.y)) });
    else select({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  }
  return (
    <div className="rec-stage rec-region">
      <div className="rec-row rec-region-title">
        <h2>框选区域</h2>
        <strong>第 2 步 · 确认录制范围</strong>
        <span className="rec-note">
          {selected ? "拖动选区移动，拖动四角缩放，在框外拖动可重选" : "在下方画面上拖动，框出要录制的区域"}
        </span>
        <span className="rec-end mono">
          原画面 {size.w} × {size.h} px
        </span>
      </div>
      <div className="rec-monitor">
        <div
          className="rec-surface"
          style={{ width: "min(100cqw, " + (100 * size.w) / size.h + "cqh)", aspectRatio: size.w / size.h }}
          onPointerDown={start}
          onPointerMove={move}
          onLostPointerCapture={() => (drag.current = null)}
          onPointerUp={() => (drag.current = null)}
        >
          <canvas ref={canvas} aria-label="框选录制范围" />
          {!selected && <div className="rec-drag-hint">按住鼠标左键拖动，松开完成框选</div>}
          {selected && (
            <div
              data-handle="move"
              className="rec-selection"
              style={{
                left: area.x * 100 + "%",
                top: area.y * 100 + "%",
                width: area.w * 100 + "%",
                height: area.h * 100 + "%",
              }}
            >
              <span>
                {w} × {h} px
              </span>
              {["nw", "ne", "sw", "se"].map((k) => (
                <i
                  key={k}
                  data-handle={k}
                  style={{
                    left: k.includes("w") ? "0%" : "100%",
                    top: k.includes("n") ? "0%" : "100%",
                    cursor: k + "-resize",
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>
      <form
        className="rec-row rec-crop"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) done(area);
        }}
      >
        {(["x", "y", "w", "h"] as const).map((k, i) => {
          const n = k === "x" || k === "w" ? size.w : size.h;
          return (
            <label key={k}>
              {["左", "上", "宽", "高"][i]}
              <input
                type="number"
                value={Math.round(area[k] * n)}
                min={0}
                max={n}
                onChange={(e) => {
                  const copy = { ...area, [k]: clamp(+e.target.value / n) };
                  copy.w = Math.min(copy.w, 1 - copy.x);
                  copy.h = Math.min(copy.h, 1 - copy.y);
                  select(copy);
                }}
              />
            </label>
          );
        })}
        <span>px</span>
        {selected && !valid && <span role="alert">宽高至少为 4 px</span>}
        <button type="button" className="btn gh" onClick={() => select(full)}>
          重新框选
        </button>
        <button type="button" className="btn" onClick={() => done()}>
          取消
        </button>
        <button type="submit" className="btn pri" disabled={!valid}>
          应用选区
        </button>
      </form>
    </div>
  );
}
