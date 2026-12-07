import { DeviceStream } from "./stream";

/**
 * One video connection and one decoder per phone, shared by every place that shows it (dock,
 * 今天, 账号, 画中画, 手机). Each frame is decoded once into an offscreen canvas and copied to the
 * visible ones; a canvas that attaches later gets the last frame at once.
 *
 * - Thumbnails (`every`) copy the latest frame at most once per interval (the dock: every 3 s).
 * - The server sends a fresh keyframe when a viewer attaches or a decoder breaks, and ends a
 *   stalled stream; this side reconnects on its own and offers `reconnect()` for the 重连 button.
 */
export type FeedState = "connecting" | "live" | "off";
type Sink = { canvas: HTMLCanvasElement; onState: (s: FeedState, msg?: string) => void; every: number; last: number };

class Feed {
  private src = document.createElement("canvas");
  private stream: DeviceStream;
  private sinks = new Set<Sink>();
  private state: FeedState = "connecting";
  private msg?: string;
  private linger: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval>;

  constructor(serial: string, private onIdle: () => void) {
    this.stream = new DeviceStream(serial, this.src, {
      onPaint: () => this.paint(false),
      onError: (m) => this.set("off", m),
      onEnded: () => this.set("connecting"),
    });
    // Thumbnails refresh on their own clock even when no new frame comes (still screen).
    this.timer = setInterval(() => this.paint(true), 1000);
  }

  private set(s: FeedState, msg?: string) {
    if (s === this.state && msg === this.msg) return;
    this.state = s;
    this.msg = msg;
    this.sinks.forEach((k) => k.onState(s, msg));
  }

  private paint(tick: boolean) {
    const { width: w, height: h } = this.src;
    if (!w || !h) return;
    if (!tick) this.set("live");
    const now = Date.now();
    for (const s of this.sinks) {
      if (s.every > 0 ? now - s.last >= s.every : !tick) this.copy(s, w, h, now);
    }
  }

  private copy(s: Sink, w: number, h: number, now: number) {
    const c = s.canvas;
    // Thumbnails are drawn small: keep their backing store small too.
    const scale = s.every > 0 ? Math.min(1, 240 / h) : 1;
    const cw = Math.round(w * scale), ch = Math.round(h * scale);
    if (c.width !== cw || c.height !== ch) {
      c.width = cw;
      c.height = ch;
      // The frame around the picture takes the phone's own shape (see `.phone .scr`): a fixed
      // shape left black bars of different widths on the sides and at the top and bottom.
      applyShape(c.parentElement, w, h);
    }
    c.getContext("2d", { alpha: false })?.drawImage(this.src, 0, 0, cw, ch);
    s.last = now;
  }

  attach(s: Sink) {
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    this.sinks.add(s);
    s.onState(this.state, this.msg);
    if (this.src.width) this.copy(s, this.src.width, this.src.height, Date.now());
  }

  detach(s: Sink) {
    this.sinks.delete(s);
    // Keep the connection a little while: switching pages detaches and re-attaches at once.
    if (this.sinks.size === 0) this.linger = setTimeout(() => this.close(), 15000);
  }

  reconnect() {
    this.set("connecting");
    this.stream.reconnect();
  }

  close() {
    clearInterval(this.timer);
    this.stream.close();
    this.onIdle();
  }
}

/**
 * Give the frame around a picture the picture's own shape: `--ar` on the frame (`.scr`, or a thumbnail), and `--arn` (the
 * same as a number) on the phone around it, which the picture-in-picture uses to size the phone so that all of it fits the window.
 */
export function applyShape(frame: HTMLElement | null, w: number, h: number) {
  if (!frame || !w || !h) return;
  frame.style.setProperty("--ar", `${w} / ${h}`);
  frame.closest<HTMLElement>(".phone")?.style.setProperty("--arn", String(w / h));
}

const feeds = new Map<string, Feed>();

/**
 * Show `serial` on `canvas` until the returned function is called. `every` > 0 makes it a
 * thumbnail refreshed at most once per `every` ms.
 */
export function watch(serial: string, canvas: HTMLCanvasElement, onState: (s: FeedState, msg?: string) => void, every = 0): () => void {
  let f = feeds.get(serial);
  if (!f) {
    f = new Feed(serial, () => feeds.delete(serial));
    feeds.set(serial, f);
  }
  const sink: Sink = { canvas, onState, every, last: 0 };
  f.attach(sink);
  return () => f!.detach(sink);
}

/** Drop and re-open the phone's stream now. */
export function reconnect(serial: string) {
  feeds.get(serial)?.reconnect();
}
