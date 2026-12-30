import type { PhoneFrame, Rect } from "./model";

export function FramePicker({
  value,
  change,
  disabled = false,
}: {
  value?: PhoneFrame;
  change: (value?: PhoneFrame) => void;
  disabled?: boolean;
}) {
  return (
    <label className="rec-frame-picker">
      手机边框
      <select
        aria-label="手机边框"
        value={value ?? ""}
        disabled={disabled}
        onChange={(e) => change((e.target.value || undefined) as PhoneFrame | undefined)}
      >
        <option value="">无边框</option>
        <option>原色钛</option>
        <option>石墨黑</option>
        <option>雾银</option>
      </select>
    </label>
  );
}

// These finishes belong to the encoded media. Keep them independent of the
// app theme and draw at output resolution, including when the source rotates.
const finishes = {
  原色钛: ["#594f43", "#bbaa96", "#f6ecde", "#967f65"],
  石墨黑: ["#181b21", "#515760", "#acb1b7", "#33383f"],
  雾银: ["#666f7c", "#c3cbd3", "#ffffff", "#8895a1"],
};
const rim = 0.046;
export function framedAspect(aspect: number, frame?: PhoneFrame) {
  if (!frame) return aspect;
  const pad = Math.min(1, aspect) * 2 * rim;
  return (aspect + pad) / (1 + pad);
}

export function drawPhoneFrame(ctx: CanvasRenderingContext2D, box: Rect, finish: PhoneFrame) {
  const { x, y, w, h } = box;
  const unit = Math.min(w, h) / (1 + 2 * rim),
    pad = unit * rim;
  const radius = unit * 0.137;
  const [shade, base, shine, edge] = finishes[finish];
  const portrait = h >= w;
  ctx.save();
  function band(inset: number, color: string | CanvasGradient) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x + inset, y + inset, w - 2 * inset, h - 2 * inset, radius - inset);
    ctx.fill();
  }
  const metal = ctx.createLinearGradient(x, y, x + w * 0.86, y + h);
  [shine, base, edge, base, shine, edge, shade, base, shine, edge].forEach((c, i) =>
    metal.addColorStop([0, 0.065, 0.18, 0.3, 0.36, 0.41, 0.72, 0.88, 0.935, 1][i], c),
  );
  // Flush buttons and a recessed earpiece run along the hardware edges.
  const vertical = portrait ? h : w;
  function key(start: number, length: number, right: boolean) {
    const side = right ? Math.min(w, h) - unit * 0.006 : 0;
    ctx.fillStyle = metal;
    ctx.beginPath();
    ctx.roundRect(
      x + (portrait ? side : start * vertical),
      y + (portrait ? start * vertical : side),
      portrait ? unit * 0.006 : length * vertical,
      portrait ? length * vertical : unit * 0.006,
      unit * 0.003,
    );
    ctx.fill();
  }
  key(0.24, 0.067, false);
  key(0.32, 0.067, false);
  key(0.29, 0.113, true);
  band(unit * 0.005, shade);
  band(unit * 0.008, metal);
  band(unit * 0.02, edge);
  band(unit * 0.022, "#090a0c");
  const glass = ctx.createLinearGradient(x, y, x + w, y + h);
  glass.addColorStop(0, "#37383d");
  glass.addColorStop(0.29, "#090a0d");
  glass.addColorStop(1, "#16171b");
  band(unit * 0.025, glass);
  ctx.fillStyle = "#030406";
  ctx.beginPath();
  if (portrait) ctx.roundRect(x + w * 0.42, y + unit * 0.027, w * 0.16, unit * 0.009, unit * 0.005);
  else ctx.roundRect(x + unit * 0.027, y + h * 0.42, unit * 0.009, h * 0.16, unit * 0.005);
  ctx.fill();
  ctx.restore();
  return { x: x + pad, y: y + pad, w: w - 2 * pad, h: h - 2 * pad, radius: radius - pad };
}
