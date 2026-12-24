import { isTauri, invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { PhoneEntry } from "../api";

export type Payload = { paths: string[] } | { phone: string; entries: PhoneEntry[] };
type Drag = (payload: Payload | null, x: number, y: number, end: boolean) => void;
let handle: Drag | undefined;
const materialEvent = "loop://desktop-material";
type Drop = { payload: Payload | null; x: number; y: number; end: boolean };

// A pointer drag from the workbench retains capture even outside its bounds.
// Resolve only the foremost Loop target, never an obscured window behind it.
function routeDrag() {
  let last: string | undefined,
    serial = 0;
  const native = isTauri() && /Win/.test(navigator.platform);
  function send(label: string, detail: Drop) {
    if (native) void emitTo(label, materialEvent, detail).catch(() => {});
    else window.dispatchEvent(new CustomEvent("loop-preview-drop-" + label, { detail }));
  }
  return async (payload: Payload | null, x: number, y: number, end: boolean) => {
    const tick = ++serial;
    let label: string | undefined;
    if (payload && native) {
      const hit = await invoke<[string, number, number] | null>("desktop_drop_target").catch(() => null);
      if (tick !== serial) return;
      if (hit) [label, x, y] = hit;
    } else if (payload && !isTauri()) {
      const panel = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-panel]")?.dataset.panel;
      if (panel && panel !== "phone") label = panel;
    }
    if (last && last !== label) send(last, { payload: null, x: 0, y: 0, end: true });
    last = end ? undefined : label;
    if (label) {
      handle?.(null, 0, 0, true);
      send(label, { payload, x, y, end });
    } else handle?.(payload, x, y, end);
  };
}

// Native desktop file drops and internal pointer gestures share hit testing.
// Only the element under the pointer can receive a file.
export function bindDrops(fn: Drag) {
  handle = fn;
  let off: Promise<() => void> | undefined;
  const win = isTauri() ? getCurrentWindow() : undefined;
  const internal =
    win && win.label !== "main"
      ? win.listen<Drop>(materialEvent, (ev) => {
          const { payload, x, y, end } = ev.payload;
          if (handle === fn) fn(payload, x / devicePixelRatio, y / devicePixelRatio, end);
        })
      : undefined;
  let files: string[] = [];
  try {
    off = getCurrentWebview().onDragDropEvent(({ payload: p }) => {
      if (handle !== fn) return;
      if (p.type === "leave") return fn(null, 0, 0, true);
      if ("paths" in p) files = p.paths;
      fn({ paths: files }, p.position.x / devicePixelRatio, p.position.y / devicePixelRatio, p.type === "drop");
    });
  } catch {
    /* browser preview */
  }
  return () => {
    handle = undefined;
    void internal?.then((f) => f());
    off?.then((f) => f()).catch(() => {});
  };
}

export function dragFiles(payload: Payload) {
  return (e: React.PointerEvent) => {
    if (e.button !== 0 || !e.isPrimary || (e.target as HTMLElement).closest("button")?.parentElement?.closest(".cchip"))
      return;
    const { clientX, clientY, pointerId } = e;
    let moving = false;
    const route = routeDrag();
    const source = e.currentTarget as HTMLElement;
    const move = (p: PointerEvent) => {
      if (p.pointerId !== pointerId) return;
      if (!moving && Math.hypot(p.clientX - clientX, p.clientY - clientY) < 7) return;
      if (!moving && source.isConnected) source.setPointerCapture(pointerId);
      moving = true;
      p.preventDefault();
      void route(payload, p.clientX, p.clientY, false);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape);
    };
    const cancel = () => {
      cleanup();
      void route(null, 0, 0, true);
    };
    const escape = (k: KeyboardEvent) => {
      if (k.key === "Escape") cancel();
    };
    const up = (p: PointerEvent) => {
      if (p.pointerId !== pointerId) return;
      cleanup();
      if (!moving) return;
      const stop = (evt: MouseEvent) => {
        evt.preventDefault();
        evt.stopImmediatePropagation();
      };
      window.addEventListener("click", stop, true);
      setTimeout(() => window.removeEventListener("click", stop, true), 50);
      void route(payload, p.clientX, p.clientY, true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape);
  };
}
