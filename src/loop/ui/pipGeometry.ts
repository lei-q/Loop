// Bootstrap dimensions before the first layout measurement. The live window
// follows the picture and measured controls (desktop/layout.ts, fitPhone).
const ratio = 2 / 5;
export const edges = ["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const;
export type Edge = typeof edges[number];
export type Bounds = { x: number; y: number; width: number; height: number };

export function panelSize(height: number, available: number) {
  const h = Math.round(Math.min(available, Math.max(640, height)));
  return { width: Math.round(h * ratio), height: h };
}

export function resizePanel(start: Bounds, edge: Edge, dx: number, dy: number, available: number): Bounds {
  const left = edge.includes("w"), top = edge.includes("n");
  const horizontal = left || edge.includes("e");
  const vertical = top || edge.includes("s");
  const dw = left ? -dx : dx;
  const dh = top ? -dy : dy;
  // Project corner motion onto the panel diagonal. A side follows its own axis.
  const delta = !horizontal ? dh : !vertical ? dw / ratio : (dw * ratio + dh) / (1 + ratio * ratio);
  const size = panelSize(start.height + delta, available);
  return {
    ...size,
    x: start.x + (left ? start.width - size.width : 0),
    y: start.y + (top ? start.height - size.height : 0),
  };
}

// dpi converts pointer deltas to physical pixels (1 for native cursor coordinates).
// The display scale converts physical dimensions back to logical desktop units.
export function resizeDesktop(start: Bounds, edge: Edge, dx: number, dy: number,
  dpi: number, scale: number, workArea: { top: number; height: number }) {
  const zoom = dpi / scale;
  const logical = { x: 0, y: 0, width: start.width / scale, height: start.height / scale };
  const next = resizePanel(logical, edge, dx * zoom, dy * zoom, workArea.height / scale);
  const width = Math.round(next.width * scale), height = Math.round(next.height * scale);
  const x = start.x + (edge.includes("w") ? start.width - width : 0);
  const y = start.y + (edge.includes("n") ? start.height - height : 0);
  // Keep the header and controls on screen even when dragging a side.
  const bottom = workArea.top + workArea.height;
  return { x, y: Math.max(workArea.top, Math.min(y, bottom - height)), width, height, savedHeight: next.height };
}
