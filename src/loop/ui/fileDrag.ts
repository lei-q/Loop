import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { PhoneEntry } from "../api";

export type Payload = { paths: string[] } | { phone: string; entries: PhoneEntry[] };
type Drag = (payload: Payload | null, x: number, y: number, end: boolean) => void;
let handle: Drag | undefined;

// Native desktop file drops and internal pointer gestures share hit testing.
// Only the element under the pointer can receive a file.
export function bindDrops(fn: Drag) {
  handle = fn;
  let off: Promise<() => void> | undefined;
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
    off?.then((f) => f()).catch(() => {});
  };
}

export function dragFiles(payload: Payload) {
  return (e: React.PointerEvent) => {
    if (e.button !== 0 || !e.isPrimary || (e.target as HTMLElement).closest("button")?.parentElement?.closest(".cchip")) return;
    const { clientX, clientY, pointerId } = e;
    let moving = false;
    const move = (p: PointerEvent) => {
      if (p.pointerId !== pointerId) return;
      if (!moving && Math.hypot(p.clientX - clientX, p.clientY - clientY) < 7) return;
      moving = true;
      p.preventDefault();
      handle?.(payload, p.clientX, p.clientY, false);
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
      handle?.(null, 0, 0, true);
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
      handle?.(payload, p.clientX, p.clientY, true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape);
  };
}
