import { useEffect, useRef, useState } from "react";
import { canvasSize, type Quality } from "./model";
import { Glyph } from "./Stage";

const presets = [
  [16, 9],
  [9, 16],
  [1, 1],
  [4, 5],
  [3, 4],
  [4, 3],
  [21, 9],
];
const resolutions = [720, 1080, 1440, 2160];
const even = (v: number) => 2 * Math.round(v / 2);
const valid = (v: number) => Number.isInteger(v) && v >= 2 && v <= 4096 && v % 2 === 0;
const fits = (width: number, height: number) => valid(width) && valid(height) && width * height <= 4096 * 2160;
function scaled(short: number, aspect: number) {
  return aspect >= 1
    ? { width: even(short * aspect), height: short }
    : { width: short, height: even(short / aspect) };
}
function ratio(w: number, h: number) {
  let a = w,
    b = h;
  while (b) [a, b] = [b, a % b];
  return [w / a, h / a];
}

type Props = { quality: Quality; locked: boolean; apply: (q: Quality) => void; open: () => void };
export function QualityPicker({ quality, locked, apply, open }: Props) {
  const { width, height, aspect } = canvasSize(quality);
  const short = Math.min(width, height);
  return (
    <select
      aria-label="成片清晰度"
      disabled={locked}
      value={resolutions.includes(short) ? short : "other"}
      onChange={(e) => {
        if (e.target.value === "custom") return open();
        const h = Number(e.target.value);
        const size = scaled(h, aspect);
        apply({
          ...quality,
          height: size.height,
          width: quality.width === undefined ? undefined : size.width,
          mbps: h === 720 ? 4 : h === 1080 ? 8 : h === 1440 ? 16 : 32,
        });
      }}
    >
      {!resolutions.includes(short) && (
        <option disabled value="other">
          自定义
        </option>
      )}
      {resolutions.map((s) => {
        const size = scaled(s, aspect);
        return (
          <option key={s} value={s} disabled={!fits(size.width, size.height)}>
            {s === 1440 ? "2K · " : s === 2160 ? "4K · " : ""}
            {s}p
          </option>
        );
      })}
      <option value="custom">自定义尺寸…</option>
    </select>
  );
}
export function SizeButton({ quality, locked, open }: Omit<Props, "apply">) {
  const { width, height } = canvasSize(quality);
  return (
    <button
      type="button"
      className="btn sm rec-end rec-size-button"
      aria-label="画布尺寸"
      aria-haspopup="dialog"
      title="调整成片像素尺寸和宽高比"
      disabled={locked}
      onClick={open}
    >
      <Glyph path="M3 5h18v14H3ZM6 12V8h5m2 8h5v-4" size={16} />
      画布{" "}
      <span className="mono">
        {width} × {height}
      </span>
      <Glyph path="m6 9 6 6 6-6" size={13} />
    </button>
  );
}

export function SizeDialog({
  quality,
  apply,
  close,
}: {
  quality: Quality;
  apply: (q: Quality) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const start = canvasSize(quality);
  const [width, setWidth] = useState(String(start.width)),
    [height, setHeight] = useState(String(start.height));
  const [axes, setAxes] = useState(() => ratio(start.width, start.height).map(String));
  const [lock, setLock] = useState(false);
  const [a, b] = axes.map(Number),
    w = Number(width),
    h = Number(height);
  const goodRatio = [a, b].every((n) => Number.isFinite(n) && n > 0);
  const error = !goodRatio
    ? "请输入大于零的宽高比"
    : !valid(w) || !valid(h)
      ? "宽和高均需为 2 至 4096 之间的偶数"
      : !fits(w, h)
        ? "总像素不能超过 4096 × 2160，请缩小尺寸"
        : "";
  const base = useRef(Math.min(start.width, start.height));
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  function setRatio(x: string, y: string) {
    setAxes([x, y]);
    setLock(true);
    if (!(Number(x) > 0 && Number(y) > 0)) return;
    const r = Number(x) / Number(y);
    // Fit very wide presets even when the current project is 4K.
    const maxShort = 2 * Math.floor(2048 / Math.max(r, 1 / r));
    const size = scaled(Math.min(base.current, maxShort || base.current), r);
    setWidth(String(size.width));
    setHeight(String(size.height));
  }
  function dimension(horizontal: boolean, value: string) {
    let u = horizontal ? value : width,
      v = horizontal ? height : value;
    if (lock && goodRatio && Number(value) > 0) {
      if (horizontal) v = String(even((Number(value) * b) / a));
      else u = String(even((Number(value) * a) / b));
    }
    setWidth(u);
    setHeight(v);
    if (valid(+u) && valid(+v)) {
      base.current = Math.min(+u, +v);
      if (!lock) setAxes(ratio(+u, +v).map(String));
    }
  }
  return (
    <dialog
      ref={dialog}
      className="rec-confirm rec-size-dialog"
      aria-label="画布尺寸"
      onCancel={close}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!error) {
            apply({ ...quality, width: w, height: h });
            close();
          }
        }}
      >
        <div className="rec-row">
          <h2>画布尺寸</h2>
          <button className="btn sm gh rec-end" type="button" onClick={close} aria-label="关闭画布尺寸">
            <Glyph path="M5 5l14 14M5 19 19 5" />
          </button>
        </div>
        <div className="rec-ratios" aria-label="常用宽高比" role="group">
          {presets.map(([x, y]) => (
            <button
              key={x + "/" + y}
              type="button"
              aria-pressed={goodRatio && Math.abs(a / b - x / y) < 0.000001}
              onClick={() => setRatio(String(x), String(y))}
            >
              <i style={{ width: Math.min(29, (25 * x) / y), height: Math.min(25, (29 * y) / x) }} />
              {x}:{y}
            </button>
          ))}
        </div>
        <div className="rec-size-body">
          <div className="rec-size-fields">
            <label>宽高比</label>
            <div className="rec-size-inputs">
              <input
                type="number"
                step="any"
                aria-label="比例宽"
                value={axes[0]}
                onChange={(e) => setRatio(e.target.value, axes[1])}
              />
              <b>∶</b>
              <input
                type="number"
                step="any"
                aria-label="比例高"
                value={axes[1]}
                onChange={(e) => setRatio(axes[0], e.target.value)}
              />
            </div>
            <label>宽 × 高 · 像素</label>
            <div className="rec-size-inputs">
              <input
                type="number"
                step="any"
                aria-label="画布宽度"
                value={width}
                onChange={(e) => dimension(true, e.target.value)}
              />
              <b>×</b>
              <input
                type="number"
                step="any"
                aria-label="画布高度"
                value={height}
                onChange={(e) => dimension(false, e.target.value)}
              />
            </div>
            <div className="rec-row">
              <label className="rec-row">
                <input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} />
                锁定比例
              </label>
              <button
                type="button"
                className="btn sm rec-end"
                onClick={() => {
                  setAxes([axes[1], axes[0]]);
                  setWidth(height);
                  setHeight(width);
                }}
              >
                交换宽高
              </button>
            </div>
          </div>
          <div className="rec-size-preview">
            {!error && (
              <>
                <div style={{ width: Math.min(124, (108 * w) / h), height: Math.min(108, (124 * h) / w) }} />
                <span>{ratio(w, h).join(" : ")}</span>
              </>
            )}
            {error && <span>尺寸待调整</span>}
          </div>
        </div>
        {error ? (
          <span role="alert">{error}</span>
        ) : (
          <span className="rec-note">应用到整个项目和成片，分轨保留原尺寸。比例换算取最近偶数。</span>
        )}
        <div className="rec-row">
          <button
            type="button"
            className="btn gh"
            onClick={() => {
              base.current = 1080;
              setRatio("16", "9");
              setLock(false);
            }}
          >
            恢复 1920 × 1080
          </button>
          <button type="button" className="btn rec-end" onClick={close}>
            取消
          </button>
          <button type="submit" className="btn pri" disabled={!!error}>
            应用尺寸
          </button>
        </div>
      </form>
    </dialog>
  );
}
