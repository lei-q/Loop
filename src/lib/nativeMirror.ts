import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { watch, type FeedState } from "./hub";
import type { StreamMeta } from "./stream";

type Update = { width: number; height: number } | { fallback: true };

/** The native wall is clipped by the WebView's scroll container only when
 * fully visible. Hand partial tiles and overlays back to the composited canvas. */
export function watchWall(serial: string, canvas: HTMLCanvasElement,
  state: (value: FeedState, message?: string) => void, onMeta?: (meta: StreamMeta) => void) {
  const fallback = () => watch(serial, canvas, state, 0, onMeta);
  if (!isTauri() || !navigator.platform.startsWith("Mac") || onMeta) return fallback();
  let closed = false;
  let failed = false;
  let release: (() => void) | undefined;
  let id: string | undefined;
  let pending = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  let lastRect = "";
  const stop = (key: string) => { void invoke("native_mirror_stop", {id:key}).catch(() => {}); };
  const detach = () => {
    generation++;
    lastRect = "";
    clearTimeout(timer);
    if (id) stop(id);
    id = undefined;
    pending = false;
  };
  const useCanvas = () => {
    detach();
    if (!closed && !release) release = fallback();
  };
  const fail = () => { failed = true; useCanvas(); };
  const sync = () => {
    frame = 0;
    if (closed || failed) return;
    const box = canvas.getBoundingClientRect();
    const clip = canvas.closest(".wall-wrap")?.getBoundingClientRect();
    const visible = !document.hidden && box.width > 0 && box.height > 0 &&
      box.top >= Math.max(0, clip?.top ?? 0) && box.bottom <= Math.min(innerHeight, clip?.bottom ?? innerHeight) &&
      box.left >= Math.max(0, clip?.left ?? 0) && box.right <= Math.min(innerWidth, clip?.right ?? innerWidth) &&
      !document.querySelector(".modal-bg, .observe, dialog[open]");
    if (!visible) { useCanvas(); return; }
    release?.();
    release = undefined;
    if (id) {
      const rect = [box.left, box.top, box.width, box.height, innerWidth, innerHeight];
      const next = rect.join(",");
      if (lastRect === next) return;
      lastRect = next;
      const current = generation;
      void invoke("native_mirror_layout", {id, rect}).catch(() => { if (current === generation) fail(); });
      return;
    }
    if (pending) return;
    const current = ++generation;
    pending = true;
    const events = new Channel<Update>();
    events.onmessage = update => {
      if (current !== generation) return;
      if ("fallback" in update) return fail();
      clearTimeout(timer);
      canvas.width = update.width;
      canvas.height = update.height;
      state("live");
    };
    timer = setTimeout(fail, 8000);
    void invoke<string>("native_mirror_start", {serial, events}).then(key => {
      if (current !== generation) return stop(key);
      id = key;
      pending = false;
      sync();
    }).catch(() => { if (current === generation) fail(); });
  };
  const schedule = () => { if (!frame && !failed) frame = requestAnimationFrame(sync); };
  const resize = new ResizeObserver(schedule);
  resize.observe(canvas);
  const overlays = new MutationObserver(schedule);
  overlays.observe(document.body, {childList:true, subtree:true});
  document.addEventListener("scroll",schedule,true);
  document.addEventListener("visibilitychange",sync);
  window.addEventListener("resize",schedule);
  schedule();
  const dispose = () => {
    window.removeEventListener("pagehide", dispose);
    closed = true;
    detach();
    release?.();
    resize.disconnect();
    overlays.disconnect();
    cancelAnimationFrame(frame);
    document.removeEventListener("scroll",schedule,true);
    document.removeEventListener("visibilitychange",sync);
    window.removeEventListener("resize",schedule);
  };
  window.addEventListener("pagehide", dispose);
  return dispose;
}
