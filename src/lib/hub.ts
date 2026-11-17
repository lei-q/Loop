import { DeviceStream } from "./stream";

/**
 * One video connection and one decoder per phone, shared by every place that shows it (dock,
 * 今天, 账号, 画中画, 手机). Each frame is decoded once into an offscreen canvas and copied to the
 * visible ones; a canvas that attaches later gets the last frame at once.
 *
 * Why: a new viewer used to open its own connection and decoder. When the phone's screen was
 * still, no new frames came and that viewer could stay black; WebView also limits how many
 * hardware decoders can be open at the same time.
 */
type Sink = { canvas: HTMLCanvasElement; onLive: () => void; onOff: () => void };

class Feed {
  private src = document.createElement("canvas");
  private stream: DeviceStream;
  private sinks = new Set<Sink>();
  private live = false;
  private linger: ReturnType<typeof setTimeout> | null = null;

  constructor(serial: string, private onIdle: () => void) {
    this.stream = new DeviceStream(serial, this.src, {
      onPaint: () => this.paint(),
      onError: () => {
        this.live = false;
        this.sinks.forEach((s) => s.onOff());
      },
      onEnded: () => {
        this.live = false;
      },
    });
  }

  private paint() {
    const { width: w, height: h } = this.src;
    if (!w || !h) return;
    this.live = true;
    for (const s of this.sinks) this.copy(s, w, h);
  }

  private copy(s: Sink, w: number, h: number) {
    const c = s.canvas;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    c.getContext("2d", { alpha: false })?.drawImage(this.src, 0, 0);
    s.onLive();
  }

  attach(s: Sink) {
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    this.sinks.add(s);
    if (this.live && this.src.width) this.copy(s, this.src.width, this.src.height);
  }

  detach(s: Sink) {
    this.sinks.delete(s);
    // Keep the connection a little while: switching pages detaches and re-attaches at once.
    if (this.sinks.size === 0) this.linger = setTimeout(() => this.close(), 15000);
  }

  close() {
    this.stream.close();
    this.onIdle();
  }
}

const feeds = new Map<string, Feed>();

/** Show `serial` on `canvas` until the returned function is called. */
export function watch(serial: string, canvas: HTMLCanvasElement, onLive: () => void, onOff: () => void): () => void {
  let f = feeds.get(serial);
  if (!f) {
    f = new Feed(serial, () => feeds.delete(serial));
    feeds.set(serial, f);
  }
  const sink = { canvas, onLive, onOff };
  f.attach(sink);
  return () => f!.detach(sink);
}
