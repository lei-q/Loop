import { DeviceStream, type StreamMeta } from "./stream";

export type FeedState = "connecting" | "live" | "off" | "ended";
type Sink = {
  canvas: HTMLCanvasElement;
  onState: (state: FeedState, message?: string) => void;
  onMeta?: (meta: StreamMeta) => void;
  every: number;
  visible: boolean;
  last: number;
  painted?: VideoFrame;
  live?: boolean;
};

// The wall, dock and full-size screens share one decoder. Draw from the same
// native frame instead of copying through a full-size intermediate canvas.
class Feed {
  private sinks = new Set<Sink>();
  private stream?: DeviceStream;
  private latest?: VideoFrame;
  private state: FeedState = "connecting";
  private message?: string;
  private meta?: StreamMeta;
  private animation?: number;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private serial: string) {
    document.addEventListener("visibilitychange", this.sync);
  }

  private set(state: FeedState, message?: string) {
    if (state === this.state && message === this.message) return;
    this.state = state;
    this.message = message;
    for (const sink of this.sinks) {
      sink.live = false;
      sink.onState(state, message);
    }
  }

  private sync = () => {
    const visible = [...this.sinks].filter(s => s.visible && !document.hidden);
    if (!visible.length) {
      this.stream?.close();
      this.stream = undefined;
      this.latest?.close();
      this.latest = undefined;
      this.meta = undefined;
      clearTimeout(this.timer);
      if (this.animation !== undefined) cancelAnimationFrame(this.animation);
      this.animation = undefined;
      this.set("connecting");
      return;
    }
    const preview = visible.every(s => s.every >= 3000);
    if (this.stream) this.stream.setPreview(preview);
    else this.stream = new DeviceStream(this.serial, preview, {
      onMeta: meta => {
        this.meta = meta;
        for (const sink of this.sinks) sink.onMeta?.(meta);
      },
      onFrame: frame => {
        this.latest?.close();
        this.latest = frame;
        this.schedule();
      },
      onError: message => this.set("off", message),
      onEnded: () => {
        this.latest?.close();
        this.latest = undefined;
        if (this.state !== "off") this.set("ended");
      },
    });
    if (this.latest) this.schedule();
  };

  private schedule = () => {
    if (this.animation === undefined) this.animation = requestAnimationFrame(this.paint);
  };

  private paint = (now: number) => {
    this.animation = undefined;
    const frame = this.latest;
    if (!frame) return;
    const { displayWidth: w, displayHeight: h } = frame;
    let wait = Infinity;
    clearTimeout(this.timer);
    for (const sink of this.sinks) {
      if (!sink.visible || sink.painted === frame) continue;
      const delay = sink.last + sink.every - now;
      if (delay > 0) {
        wait = Math.min(wait, delay);
        continue;
      }
      const canvas = sink.canvas;
      const scale = sink.every ? Math.min(1, 240 / h) : 1;
      const width = Math.round(w * scale), height = Math.round(h * scale);
      if (canvas.width !== width || canvas.height !== height || !sink.painted) {
        canvas.width = width;
        canvas.height = height;
        applyShape(canvas.parentElement, w, h);
      }
      try {
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx || ctx.isContextLost?.()) throw new Error("canvas unavailable");
        ctx.drawImage(frame, 0, 0, width, height);
      } catch {
        sink.live = false;
        sink.onState("off", "画面绘制失败，正在重试");
        wait = Math.min(wait, 500);
        continue;
      }
      // A thumbnail painting successfully says nothing about a newly mounted big screen.
      this.state = "live";
      this.message = undefined;
      if (!sink.live) sink.onState("live");
      sink.live = true;
      sink.painted = frame;
      sink.last = now;
    }
    if (Number.isFinite(wait)) this.timer = setTimeout(this.schedule, wait);
  };

  attach(sink: Sink) {
    this.sinks.add(sink);
    sink.onState(this.state === "live" ? "connecting" : this.state, this.message);
    const redraw = () => {
      sink.painted = undefined;
      sink.last = -Infinity;
      this.sync();
    };
    sink.canvas.addEventListener("contextrestored", redraw);
    if (this.meta) sink.onMeta?.(this.meta);
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (!this.sinks.has(sink)) return;
      sink.visible = entries[entries.length - 1].isIntersecting;
      this.sync();
    });
    observer?.observe(sink.canvas);
    sink.visible = !observer;
    this.sync();
    return () => {
      sink.canvas.removeEventListener("contextrestored", redraw);
      observer?.disconnect();
      this.sinks.delete(sink);
      this.sync();
      if (!this.sinks.size) {
        document.removeEventListener("visibilitychange", this.sync);
        feeds.delete(this.serial);
      }
    };
  }

  reconnect() {
    this.latest?.close();
    this.latest = undefined;
    this.set("connecting");
    this.stream?.reconnect();
  }
}

/**
 * Give the frame around a picture the picture's own shape: `--ar` on the frame (`.scr`, or a thumbnail), and `--arn` (the
 * same as a number) on the sizing container so the screen and its controls reflow together on rotation.
 */
export function applyShape(frame: HTMLElement | null, w: number, h: number) {
  if (!frame || !w || !h) return;
  frame.style.setProperty("--ar", `${w} / ${h}`);
  frame.closest<HTMLElement>(".phone-fit")?.style.setProperty("--arn", String(w / h));
}

const feeds = new Map<string, Feed>();

export function watch(serial: string, canvas: HTMLCanvasElement, onState: Sink["onState"], every = 0, onMeta?: Sink["onMeta"]) {
  let feed = feeds.get(serial);
  if (!feed) {
    feed = new Feed(serial);
    feeds.set(serial, feed);
  }
  return feed.attach({canvas, onState, onMeta, every, visible: false, last: -Infinity});
}

export function reconnect(serial: string) {
  feeds.get(serial)?.reconnect();
}
