import type { Observation, ScreenElement } from "./loop.ts";

type Bounds = ScreenElement["bounds"];
type Direction = "up" | "down" | "left" | "right";

/** 评测设备的物理底边恰好在逻辑高度的 75%。所有回放和模型动作共用安全区。 */
export function swipePixels(
  args: Record<string, unknown>, screen: Observation["screen"], bounds?: Bounds,
): Record<string, number> | null {
  const direction = args["direction"];
  if (!screen || screen.width <= 0 || screen.height <= 0) return null;
  const { width, height } = screen;
  const [left, top, right, bottom] = bounds ?? [0, 0, width, height];
  const x0 = Math.max(left, width * 0.1);
  const x1 = Math.min(right, width * 0.9);
  const y0 = Math.max(top, height * 0.15);
  const y1 = Math.min(bottom, height * 0.72);
  const ratio = args["ratio"] ?? (bounds ? 0.6 : 1);
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) return null;
  const x = (x0 + x1) / 2;
  const y = (y0 + y1) / 2;
  const dx = (x1 - x0) * ratio / 2;
  const dy = (y1 - y0) * ratio / 2;
  if (x1 - x0 < 20 || y1 - y0 < 20) return null;
  if (direction === "up" || direction === "down") {
    const offset = direction === "up" ? dy : -dy;
    return dy >= 8 ? { x1: Math.round(x), y1: Math.round(y + offset), x2: Math.round(x), y2: Math.round(y - offset) } : null;
  }
  if (direction === "left" || direction === "right") {
    const offset = direction === "left" ? dx : -dx;
    return dx >= 8 ? { x1: Math.round(x + offset), y1: Math.round(y), x2: Math.round(x - offset), y2: Math.round(y) } : null;
  }
  return null;
}

function labelsIn(elements: readonly ScreenElement[], bounds: Bounds): string[] {
  const [left, top, right, bottom] = bounds;
  return elements.filter((e) => {
    const [l, t, r, b] = e.bounds;
    const x = (l + r) / 2;
    const y = (t + b) / 2;
    return !e.scrollable && x >= left && x < right && y >= top && y < bottom;
  }).flatMap((e) => [e.text, e.desc]).filter(Boolean);
}

/** 只保存这次模型决策的局部目标。每一划重新定位并走完整执行循环。 */
export class ScrollSequence {
  private readonly seen = new Set<string>();
  private remaining: number;
  private readonly container: ScreenElement;
  private readonly page: string;
  private readonly target: string;
  private readonly direction: Direction;
  private readonly ratio: number;

  constructor(obs: Observation, container: ScreenElement, target: string, direction: Direction, ratio: number, limit: number) {
    this.container = container;
    this.target = target;
    this.direction = direction;
    this.ratio = ratio;
    this.remaining = limit;
    this.page = JSON.stringify([obs.package, obs.activity]);
  }

  next(obs: Observation): { args: Record<string, unknown> } | { reason: string } {
    if (this.page !== JSON.stringify([obs.package, obs.activity]) || obs.popup || obs.popupDismiss || obs.screenOnly)
      return { reason: "页面或弹窗发生变化，已停止滚动" };
    const elements = obs.elements ?? [];
    const matches = elements.filter((e) => e.scrollable && e.enabled !== false &&
      e.resourceId === this.container.resourceId && e.bounds.every((v, i) => v === this.container.bounds[i]));
    if (matches.length !== 1) return { reason: "无法重新定位唯一滚动容器" };
    const bounds = matches[0]!.bounds;
    const labels = labelsIn(elements, bounds);
    if (labels.some((s) => s.includes(this.target))) return { reason: "目标已出现在容器内，请核对" };
    if (!this.remaining) return { reason: "已达到滚动次数上限" };
    const signature = JSON.stringify(labels);
    if (this.seen.has(signature)) return { reason: "容器内没有新增内容，已停止滚动" };
    const args = swipePixels({ direction: this.direction, ratio: this.ratio }, obs.screen, bounds);
    if (!args) return { reason: "容器可滑动区域不足" };
    this.seen.add(signature);
    this.remaining--;
    return { args: { ...args, container: bounds } };
  }
}
