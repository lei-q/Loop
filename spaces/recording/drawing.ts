import { drawPhoneFrame, framedAspect } from "./PhoneFrame";
import { pictures, program, view, type Rect, type Picture, type Ink, type Mix, type Point } from "./model";

export type Frame = HTMLVideoElement | HTMLCanvasElement;
export type Frames = Partial<Record<Picture, Frame>>;
export const full: Rect = { x: 0, y: 0, w: 1, h: 1 };
export const clamp = (v: number) => Math.max(0, Math.min(1, v));
export function dimensions(frame: Frame) {
  return frame instanceof HTMLVideoElement
    ? { w: frame.videoWidth, h: frame.videoHeight }
    : { w: frame.width, h: frame.height };
}
export function fit(aspect: number, box: Rect) {
  const w = Math.min(box.w, box.h * aspect),
    h = w / aspect;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

export function cropFrame(source: Frame, rect: Rect, output: HTMLCanvasElement, resize: boolean) {
  const { w, h } = dimensions(source);
  if (!w || !h) return;
  if (resize) {
    output.width = Math.max(2, 2 * Math.floor((w * rect.w) / 2));
    output.height = Math.max(2, 2 * Math.floor((h * rect.h) / 2));
  }
  output
    .getContext("2d")!
    .drawImage(source, w * rect.x, h * rect.y, w * rect.w, h * rect.h, 0, 0, output.width, output.height);
}

export function draw(canvas: HTMLCanvasElement, frames: Frames, mix: Mix, ink: Ink[], ms: number) {
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const { width: w, height: h } = canvas;
  ctx.clearRect(0, 0, w, h);
  const keys = pictures(Object.keys(frames) as Picture[]);
  const active = program(mix, keys);
  const overlays: Partial<Record<Picture, Rect>> = {};
  let primary: Rect = { x: 0, y: 0, w, h };
  active.forEach((key, i) => {
    const source = frames[key]!;
    const size = dimensions(source);
    if (!size.w || !size.h) return;
    const setting = view(mix, key);
    const rotation = setting.turn;
    const aspect = rotation % 180 ? size.h / size.w : size.w / size.h;
    const frame = key.startsWith("phone") ? setting.phoneFrame : undefined;
    const shape = frame || (!i && keys.length > 1) ? "原比例" : setting.shape;
    const ratio =
      shape === "圆形" || shape === "方形"
        ? 1
        : shape === "竖屏"
          ? 9 / 16
          : shape === "横屏"
            ? 16 / 9
            : framedAspect(aspect, frame);
    let box: Rect;
    if (i && setting.freeSize !== undefined) {
      box = fit(ratio, { x: 0, y: 0, w: w * setting.freeSize, h: h * setting.freeSize });
      box.x = (w - box.w) * (setting.pos?.x ?? 0.5);
      box.y = (h - box.h) * (setting.pos?.y ?? 0.5);
    } else if (i) {
      const slot = i;
      const pos = setting.pos ?? {
        x: slot % 2 ? 0.96 : 0.04,
        y: 1 - ((Math.floor((slot - 1) / 2) % 3) * 0.45 + 0.06),
      };
      box = fit(ratio, {
        x: 0,
        y: 0,
        w: primary.w * setting.scale,
        h: primary.h * Math.min(0.92, setting.scale * 2.25),
      });
      box.x = primary.x + (primary.w - box.w) * pos.x;
      box.y = primary.y + (primary.h - box.h) * pos.y;
    } else {
      const scale = setting.size ?? 1;
      box = fit(ratio, { x: 0, y: 0, w: w * scale, h: h * scale });
      box.x = (w - box.w) * (setting.mainPos?.x ?? 0.5);
      box.y = (h - box.h) * (setting.mainPos?.y ?? 0.5);
    }
    if (!i) {
      // Preserve legacy inset sizing against the original fitted source even
      // after the main layer is moved or scaled independently.
      primary = fit(ratio, { x: 0, y: 0, w, h });
    }
    overlays[key] = { x: box.x / w, y: box.y / h, w: box.w / w, h: box.h / h };
    ctx.save();
    const screen = frame ? drawPhoneFrame(ctx, box, frame) : undefined;
    if (screen) box = screen;
    ctx.beginPath();
    if (screen) ctx.roundRect(screen.x, screen.y, screen.w, screen.h, screen.radius);
    else if (shape === "圆形") ctx.arc(box.x + box.w / 2, box.y + box.h / 2, box.w / 2, 0, Math.PI * 2);
    else if (shape === "圆角") ctx.roundRect(box.x, box.y, box.w, box.h, Math.min(box.w, box.h) * 0.14);
    else ctx.rect(box.x, box.y, box.w, box.h);
    ctx.clip();
    ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
    if (setting.mirror) ctx.scale(-1, 1);
    ctx.rotate((rotation * Math.PI) / 180);
    const width = Math.max(box.w, box.h * aspect),
      height = width / aspect;
    const [dw, dh] = rotation % 180 ? [height, width] : [width, height];
    ctx.drawImage(source, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  });
  for (const item of ink) {
    if ((item.until ?? Infinity) <= ms || item.points[0].at > ms) continue;
    const points = item.points.filter((p) => p.at <= ms);
    const pixel = (p: Point) => ({ x: p.x * w, y: p.y * h });
    const a = pixel(points[0]),
      b = pixel(points[points.length - 1]);
    const unit = Math.min(w, h) / 720;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = item.color;
    ctx.lineWidth = 4 * unit;
    ctx.lineJoin = ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    switch (item.tool) {
      case "文字":
        ctx.font = "bold " + 32 * unit + "px sans-serif";
        ctx.textBaseline = "top";
        ctx.fillText(item.text || "", a.x, a.y);
        break;
      case "激光笔":
        ctx.beginPath();
        ctx.arc(b.x, b.y, 9 * unit, 0, 2 * Math.PI);
        ctx.shadowColor = item.color;
        ctx.shadowBlur = 18 * unit;
        ctx.fill();
        break;
      case "放大镜": {
        const r = unit * 109;
        ctx.beginPath();
        ctx.arc(b.x, b.y, r, 0, 2 * Math.PI);
        ctx.clip();
        ctx.drawImage(canvas, b.x - r / 2, b.y - r / 2, r, r, b.x - r, b.y - r, 2 * r, 2 * r);
        ctx.stroke();
        break;
      }
      case "方框":
        ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
        break;
      case "箭头": {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        ctx.lineTo(b.x, b.y);
        for (const delta of [-0.5, 0.5]) {
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(b.x - 22 * unit * Math.cos(angle + delta), b.y - 22 * unit * Math.sin(angle + delta));
        }
        ctx.stroke();
        break;
      }
      case "画笔":
        for (const p of points) ctx.lineTo(p.x * w, p.y * h);
        ctx.stroke();
    }
    ctx.restore();
  }
  return overlays;
}
