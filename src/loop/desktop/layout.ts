import { panelSize, resizeDesktop, type Bounds, type Edge } from "../ui/pipGeometry.ts";

export type Panel = "phone" | "sidebar" | "capsule" | "orb" | "chat" | "tasks" | "todo";
export type Side = "left" | "right" | "top" | "bottom";
export type Area = Bounds & { name: string | null; scale: number };
export type Point = { x: number; y: number };
export type Layout = Bounds & {
  area: Area; side: Side | null; pinned: boolean; tabOffset?: number;
  preferredPhoneWidth?: number; // logical width before fitting a short monitor
};
export const hoverDelay = 300;
export const leaveDelay = 800;
export const keyOf = (panel: Panel) => "loop.desktop.layout." + panel;
export const titles: Record<Panel, string> = {
  phone: "手机",
  sidebar: "侧边栏",
  capsule: "悬浮胶囊",
  orb: "生命体",
  chat: "独立对话",
  tasks: "任务进度",
  todo: "待办",
};

// On macOS AppKit positions windows in global points. Tauri reports each
// monitor's work area in that monitor's pixels, even for negative origins.
export function inPoints(a: Area): Area {
  const s = a.scale;
  return { name: a.name, scale: 1, x: a.x / s, y: a.y / s, width: a.width / s, height: a.height / s };
}

// Width, height and minimum size, in logical desktop units.
const sizes: Record<Panel, [number, number, number, number]> = {
  phone: [332, 830, 256, 640],
  sidebar: [398, 840, 342, 400],
  capsule: [392, 116, 332, 116],
  orb: [108, 108, 80, 80],
  chat: [424, 608, 330, 360],
  tasks: [370, 442, 310, 268],
  todo: [370, 368, 310, 240],
};
const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, n)));
const right = (r: Bounds) => r.x + r.width;
const bottom = (r: Bounds) => r.y + r.height;
const sides: Side[] = ["left", "right", "top", "bottom"];

export function readLayout(raw: string | null): Layout | null {
  try {
    const l = JSON.parse(raw || "null");
    if (
      !l ||
      !l.area ||
      ![l, l.area].every((r) => [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0) ||
      !(l.area.scale > 0 && Number.isFinite(l.area.scale)) ||
      !(l.side === null || sides.includes(l.side)) ||
      typeof l.pinned !== "boolean"
    )
      return null;
    if (!Number.isFinite(l.tabOffset)) delete l.tabOffset;
    if (!Number.isFinite(l.preferredPhoneWidth) || l.preferredPhoneWidth <= 0) delete l.preferredPhoneWidth;
    return l;
  } catch {
    return null;
  }
}

export function screenFor(point: Point, areas: Area[], fallback: Area) {
  return areas.find((a) => point.x >= a.x && point.x < right(a) && point.y >= a.y && point.y < bottom(a)) ?? fallback;
}

// The stream scales, but the header, bezel and tools keep their own size.
// Insets are measured in logical desktop units, not physical display pixels.
export type PhoneFit = { aspect: number; insetX: number; insetY: number };

function maxPhoneWidth(area: Area, fit: PhoneFit) {
  const w = (area.height - fit.insetY * area.scale) * fit.aspect + fit.insetX * area.scale;
  return Math.min(area.width, Math.max(Math.round(sizes.phone[2] * area.scale), Math.ceil(w)));
}

function sizeFor(panel: Panel, area: Area, w: number, h: number, fit?: PhoneFit) {
  const s = area.scale;
  const [, , minW, minH] = sizes[panel];
  let width = clamp(w, Math.min(minW * s, area.width), area.width);
  let height = clamp(h, Math.min(minH * s, area.height), area.height);
  if (panel === "phone" && fit) {
    const preferredPhoneWidth = width / s;
    width = Math.min(width, maxPhoneWidth(area, fit));
    height = Math.min(area.height, Math.ceil(Math.max(0, width - fit.insetX * s) / fit.aspect + fit.insetY * s));
    return { width, height, preferredPhoneWidth };
  } else if (panel === "phone") {
    const size = panelSize(h / s, Math.min(area.height, area.width * 2.5) / s);
    width = Math.round(size.width * s);
    height = Math.round(size.height * s);
  }
  if (panel === "orb") width = height = Math.min(width, height, Math.round(196 * s));
  if (panel === "capsule") height = Math.min(height, Math.round(156 * s));
  return { width: Math.min(width, area.width), height: Math.min(height, area.height) };
}

export function align(l: Layout): Layout {
  const a = l.area;
  const x = l.side === "left" ? a.x : l.side === "right" ? right(a) - l.width : l.x;
  const y = l.side === "top" ? a.y : l.side === "bottom" ? bottom(a) - l.height : l.y;
  return { ...l, x: clamp(x, a.x, right(a) - l.width), y: clamp(y, a.y, bottom(a) - l.height) };
}

export function fitPhone(l: Layout, fit: PhoneFit): Layout {
  const width = l.preferredPhoneWidth ? l.preferredPhoneWidth * l.area.scale : l.width;
  return align({ ...l, ...sizeFor("phone", l.area, width, l.height, fit) });
}

export function restorePhoneSize(l: Layout, fit?: PhoneFit): Layout {
  const area = l.area;
  const normal = restore("phone", null, [area], area, undefined, fit);
  return align({ ...normal, pinned: l.pinned, x: l.x + (l.width - normal.width) / 2, y: l.y });
}

export function restore(
  panel: Panel,
  saved: Layout | null,
  areas: Area[],
  fallback: Area,
  phoneHeight?: number,
  fit?: PhoneFit,
): Layout {
  const old = saved?.area;
  const area =
    (old && areas.find((a) => a.name && a.name === old.name)) ||
    (old && areas.find((a) => a.x === old.x && a.y === old.y)) ||
    fallback;
  const s = area.scale,
    ratio = s / (old?.scale ?? 1);
  const [w, h] = sizes[panel];
  const box = sizeFor(
    panel,
    area,
    fit && saved?.preferredPhoneWidth ? saved.preferredPhoneWidth * s : saved ? saved.width * ratio : w * s,
    saved
      ? saved.height * ratio
      : panel === "sidebar"
        ? area.height
        : (panel === "phone" && phoneHeight ? phoneHeight : h) * s,
    fit,
  );
  // A saved height includes the previous phone's tools and orientation.
  if (panel === "phone" && saved && !fit) {
    box.width = clamp(saved.width * ratio, Math.min(sizes.phone[2] * s, area.width), area.width);
    box.height = clamp(saved.height * ratio, 1, area.height);
    if (saved.preferredPhoneWidth) box.preferredPhoneWidth = saved.preferredPhoneWidth;
  }
  const inset = panel === "sidebar" ? 0 : 24;
  const shift = panel === "chat" ? 820 : panel === "tasks" || panel === "todo" ? 410 : 0;
  const y =
    panel === "tasks"
      ? 24
      : panel === "todo"
        ? area.height / s - box.height / s - 24
        : panel === "orb" || panel === "capsule"
          ? area.height / s - box.height / s - 32
          : (area.height - box.height) / s / 2;
  return align({
    ...box,
    area,
    side: saved?.side ?? null,
    pinned: saved?.pinned ?? true,
    ...(saved?.tabOffset != null ? { tabOffset: saved.tabOffset } : {}),
    x:
      saved && old
        ? area.x + (saved.x - old.x) * ratio
        : panel === "phone"
          ? area.x + 96 * s
          : right(area) - box.width - (inset + shift) * s,
    y: saved && old ? area.y + (saved.y - old.y) * ratio : area.y + y * s,
  });
}

export function movePanel(panel: Panel, start: Layout, grab: Point, cursor: Point, area: Area, snap: boolean, fit?: PhoneFit): Layout {
  const ratio = area.scale / start.area.scale;
  const width = fit && start.preferredPhoneWidth ? start.preferredPhoneWidth * area.scale : start.width * ratio;
  const size = sizeFor(panel, area, width, start.height * ratio, fit);
  const box = { ...size, x: cursor.x - grab.x * ratio, y: cursor.y - grab.y * ratio };
  const distances = [box.x - area.x, right(area) - right(box), box.y - area.y, bottom(area) - bottom(box)];
  // Sliding away from one edge at a corner must not immediately dock on
  // the other edge. A full-height panel can only dock horizontally.
  const pointer = [cursor.x - area.x, right(area) - cursor.x, cursor.y - area.y, bottom(area) - cursor.y];
  const was = [start.x - area.x, right(area) - right(start), start.y - area.y, bottom(area) - bottom(start)];
  const threshold = 18 * area.scale;
  const candidates = sides.filter(
    (_, i) => distances[i] <= threshold &&
      (area.x !== start.area.x || area.y !== start.area.y || was[i] > threshold ||
        was[i] - distances[i] >= 4 * area.scale || pointer[i] <= threshold) &&
      (i < 2 ? size.width < area.width : size.height < area.height),
  );
  // When a tall phone overflows two edges, prefer the one under the grip.
  const nearest = candidates.sort((a, b) => pointer[sides.indexOf(a)] - pointer[sides.indexOf(b)])[0];
  const side = snap && nearest ? nearest : null;
  return align({ ...box, area, side, pinned: start.pinned });
}

export function resize(panel: Panel, start: Layout, edge: Edge, dx: number, dy: number, fit?: PhoneFit): Layout {
  const { area } = start;
  const s = area.scale;
  const dw = edge.includes("w") ? -dx : edge.includes("e") ? dx : 0;
  const dh = edge.includes("n") ? -dy : edge.includes("s") ? dy : 0;
  let w = start.width + dw,
    h = start.height + dh;
  if (panel === "phone" && fit) {
    const a = fit.aspect;
    const delta = edge.length === 2 ? (dw * a + dh) * a / (1 + a * a) : dw || dh * a;
    w = Math.min(start.width + delta, maxPhoneWidth(area, fit));
  } else if (panel === "phone") {
    // Pointer coordinates are already physical, so no WebView zoom remains.
    h = resizeDesktop(start, edge, dx, dy, 1, s, { top: area.y, height: area.height }).height;
  }
  if (panel === "orb") w = h = start.width + (Math.abs(dw) > Math.abs(dh) ? dw : dh);
  const size = sizeFor(panel, area, w, h, fit);
  return align({
    ...start,
    ...size,
    x: edge.includes("w") ? right(start) - size.width : start.x,
    y: edge.includes("n") ? bottom(start) - size.height : start.y,
  });
}

export function tabBounds(l: Layout): Bounds {
  const { area, side } = l;
  if (!side) return l;
  const vertical = side === "left" || side === "right";
  const width = Math.round((vertical ? 18 : 86) * area.scale);
  const height = Math.round((vertical ? 86 : 18) * area.scale);
  const offset = (l.tabOffset ?? 0) * area.scale;
  return align({
    ...l,
    width,
    height,
    x: l.x + (l.width - width) / 2 + (vertical ? 0 : offset),
    y: l.y + (l.height - height) / 2 + (vertical ? offset : 0),
  });
}

// Keep neighboring handles reachable when several panels share an edge.
// Only the handle shifts. Expanding still restores the user's exact placement.
export function reserveTab(l: Layout, others: Layout[]): Layout {
  if (!l.side) return l;
  const neighbors = others
    .filter((t) => t.side === l.side && t.area.x === l.area.x && t.area.y === l.area.y)
    .map(tabBounds);
  const vertical = l.side === "left" || l.side === "right";
  for (let i = 0; i <= neighbors.length; i++) {
    for (const sign of [1, -1]) {
      const candidate = { ...l, tabOffset: sign * i * 94 };
      const tab = tabBounds(candidate);
      if (neighbors.every((t) => Math.abs(vertical ? t.y - tab.y : t.x - tab.x) >= 90 * l.area.scale)) return candidate;
    }
  }
  return l;
}

export function canFold(l: Layout, busy: boolean, interacting: boolean) {
  return Boolean(l.side && !busy && !interacting);
}
