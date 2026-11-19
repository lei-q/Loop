import { hasParamSets, parseConfig } from "./h264";
import { wsUrl } from "./api";

const FLAG_CONFIG = 1;
const FLAG_KEY = 2;

export interface StreamMeta {
  serial: string;
  deviceName: string;
  width: number;
  height: number;
}

export interface StreamCallbacks {
  onMeta?: (m: StreamMeta) => void;
  onSize?: (w: number, h: number) => void;
  onError?: (msg: string) => void;
  onEnded?: () => void;
  /** Called after each frame is drawn onto the canvas. */
  onPaint?: () => void;
}

/**
 * Receives the device's H.264 stream over WebSocket and paints it onto a canvas with WebCodecs.
 * Drops to the next keyframe whenever the decoder or the socket falls behind, so a busy grid
 * of 30 phones degrades to lower fps instead of growing latency.
 */
export class DeviceStream {
  private ws: WebSocket | null = null;
  private decoder: VideoDecoder | null = null;
  private codec: string | null = null;
  /** The last SPS/PPS (Annex-B), put in front of keyframes that come without them. */
  private config: Uint8Array | null = null;
  private waitKey = true;
  private closed = false;
  private w = 0;
  private h = 0;
  private ctx: CanvasRenderingContext2D;

  constructor(private serial: string, private canvas: HTMLCanvasElement, private cb: StreamCallbacks) {
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.open();
  }

  private async open() {
    let url: string;
    try {
      url = await wsUrl(`/video/${encodeURIComponent(this.serial)}`);
    } catch {
      setTimeout(() => !this.closed && this.open(), 2000);
      return;
    }
    if (this.closed) return;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    ws.onmessage = (e) => {
      if (typeof e.data === "string") return this.onText(e.data);
      this.onPacket(new Uint8Array(e.data));
    };
    ws.onclose = () => {
      if (this.closed) return;
      this.live = false;
      this.cb.onEnded?.();
      // MVP: a dropped stream recovers within 10 s. Reconnect with a short backoff.
      const wait = Math.min(8000, 1000 * 2 ** this.retries++);
      setTimeout(() => !this.closed && this.open(), wait);
    };
    ws.onopen = () => {
      this.retries = 0;
    };
    this.ws = ws;
  }

  /** Ask the phone for a fresh keyframe (after a decoder error or a lag). */
  private askKey() {
    const now = Date.now();
    if (now - this.lastAsk < 1500) return;
    this.lastAsk = now;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("key");
  }
  private lastAsk = 0;

  /** Drop the connection and start over now (the 重连 button). */
  reconnect() {
    this.retries = 0;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
    else this.open();
  }

  private retries = 0;
  /** False after a disconnect until the first frame of the new connection. */
  private live = false;

  private onText(s: string) {
    const m = JSON.parse(s);
    if (m.type === "meta") this.cb.onMeta?.(m.info);
    else if (m.type === "error") this.cb.onError?.(m.message);
    else if (m.type === "lagged") {
      this.waitKey = true;
      this.askKey();
    }
    else if (m.type === "ended") this.cb.onEnded?.();
  }

  private onPacket(p: Uint8Array) {
    const flags = p[0];
    const pts = Number(new DataView(p.buffer, p.byteOffset + 1, 8).getBigUint64(0));
    const data = p.subarray(9);
    if (flags & FLAG_CONFIG) return this.configure(data);
    const key = (flags & FLAG_KEY) !== 0;
    // A decoder error closes the decoder for good; rebuild it and resume at the next keyframe.
    if (this.decoder?.state === "closed" && key) this.createDecoder();
    const dec = this.decoder;
    if (!dec || dec.state !== "configured") return;
    if (dec.decodeQueueSize > 20) {
      this.waitKey = true;
      this.askKey();
    }
    if (this.waitKey && !key) return;
    this.waitKey = false;
    // The decoder runs in Annex-B mode and needs SPS/PPS in the stream. Many encoders repeat
    // them before every keyframe; others (MediaTek's c2.mtk.avc.encoder on OPPO / vivo / Xiaomi,
    // among others) send them once, in the config packet. Like scrcpy's packet merger, put the
    // config in front of a keyframe that lacks it, or those phones never show a picture.
    const chunk = key && this.config && !hasParamSets(data) ? concat(this.config, data) : data;
    try {
      dec.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: pts, data: chunk }));
    } catch (e) {
      console.warn("decode", this.serial, e);
      this.waitKey = true;
      this.askKey();
    }
  }

  private configure(annexb: Uint8Array) {
    const cfg = parseConfig(annexb);
    if (!cfg) return;
    this.config = annexb.slice();
    this.codec = cfg.codec;
    this.createDecoder();
  }

  /**
   * Annex-B mode (no description): WKWebView fails on AVCC input from this stream while decoding
   * Annex-B fine; WebView2 accepts both. SPS/PPS must then be in-band: see onPacket.
   */
  private createDecoder() {
    if (!this.codec) return;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = new VideoDecoder({
      output: (frame) => this.paint(frame),
      error: (e) => {
        // On a still screen no keyframe comes by itself; ask the encoder for one. The decoder
        // is rebuilt when it arrives (see onPacket).
        console.warn("decoder error", this.serial, e);
        this.waitKey = true;
        this.askKey();
      },
    });
    this.decoder.configure({ codec: this.codec, optimizeForLatency: true });
    this.waitKey = true;
  }

  private paint(frame: VideoFrame) {
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (w !== this.w || h !== this.h || !this.live) {
      this.w = this.canvas.width = w;
      this.h = this.canvas.height = h;
      this.live = true;
      this.cb.onSize?.(w, h);
    }
    this.ctx.drawImage(frame, 0, 0);
    frame.close();
    this.cb.onPaint?.();
  }

  close() {
    this.closed = true;
    this.ws?.close();
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
