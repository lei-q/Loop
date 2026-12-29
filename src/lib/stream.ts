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
  onOrientation?: (degrees: number) => void;
  onMeta?: (m: StreamMeta) => void;
  onError?: (msg: string) => void;
  onEnded?: () => void;
  /** The receiver owns the frame until it is replaced or detached. */
  onFrame: (frame: VideoFrame) => void;
}

/**
 * Receives the device's H.264 stream over WebSocket and decodes it with WebCodecs.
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
  private generation = 0;
  private retries = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private hardware = true;

  constructor(private serial: string, private preview: boolean, private cb: StreamCallbacks,
    private camera?: "front" | "back") {
    void this.open();
  }

  private async open() {
    const generation = ++this.generation;
    try {
      const url = await wsUrl((this.camera ? '/record/' + this.camera + '/' : '/video/') + encodeURIComponent(this.serial));
      if (this.closed || generation !== this.generation) return;
      const initial = this.preview;
      const ws = new WebSocket(url + (initial ? '&preview=1' : ''));
      this.ws = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        if (ws !== this.ws) return;
        if (initial !== this.preview) ws.send(this.preview ? 'preview' : 'live');
      };
      ws.onmessage = (e) => {
        if (ws !== this.ws) return;
        if (typeof e.data === 'string') return this.onText(e.data);
        this.onPacket(new Uint8Array(e.data));
      };
      ws.onclose = () => {
        if (ws !== this.ws) return;
        this.disconnect();
        this.cb.onEnded?.();
        this.scheduleRetry();
      };
    } catch {
      if (this.camera && !this.closed) this.cb.onError?.("手机摄像头连接失败");
      if (generation === this.generation) this.scheduleRetry();
    }
  }

  private scheduleRetry() {
    if (this.closed || this.camera) return;
    const wait = Math.min(8000, 1000 * 2 ** this.retries++);
    this.retry = setTimeout(() => void this.open(), wait);
  }

  setPreview(preview: boolean) {
    if (this.preview === preview) return;
    this.preview = preview;
    if (!preview) this.waitKey = true;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(preview ? 'preview' : 'live');
  }

  private disconnect() {
    this.generation++;
    clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
    this.config = null;
    this.codec = null;
    this.waitKey = true;
    this.lastAsk = 0;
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
    if (this.closed) return;
    this.disconnect();
    this.retries = 0;
    void this.open();
  }

  private onText(s: string) {
    const m = JSON.parse(s);
    if (m.type === "meta") this.cb.onMeta?.(m.info);
    else if (m.type === "orientation" && this.camera && [0,90,180,270].includes(m.degrees)) this.cb.onOrientation?.(m.degrees);
    else if (m.type === "error") this.cb.onError?.(m.message);
    else if (m.type === "lagged") {
      this.waitKey = true;
      this.askKey();
    }
    else if (m.type === "ended") this.cb.onEnded?.();
  }

  private onPacket(p: Uint8Array) {
    if (p.length <= 9) return;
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
      if (!this.waitKey) this.askKey();
      this.waitKey = true;
      if (!key) return;
      // Discard the backlog, then decode this keyframe with a fresh reference chain.
      this.createDecoder();
    }
    if ((this.waitKey || this.preview) && !key) return;
    this.waitKey = false;
    // The decoder runs in Annex-B mode and needs SPS/PPS in the stream. Many encoders repeat
    // them before every keyframe; others (MediaTek's c2.mtk.avc.encoder on OPPO / vivo / Xiaomi,
    // among others) send them once, in the config packet. Like scrcpy's packet merger, put the
    // config in front of a keyframe that lacks it, or those phones never show a picture.
    const chunk = key && this.config && !hasParamSets(data) ? concat(this.config, data) : data;
    try {
      this.decoder?.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: pts, data: chunk }));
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
    if (typeof VideoDecoder === "undefined") {
      this.cb.onError?.("当前系统缺少 H.264 视频解码支持");
      return;
    }
    const decoder = new VideoDecoder({
      output: frame => {
        if (this.decoder !== decoder) return frame.close();
        this.retries = 0;
        this.cb.onFrame(frame);
      },
      error: () => {
        if (this.decoder !== decoder) return;
        this.hardware = false;
        this.waitKey = true;
        this.askKey();
      },
    });
    this.decoder = decoder;
    this.waitKey = true;
    try {
      decoder.configure({ codec: this.codec, optimizeForLatency: true,
        hardwareAcceleration: this.hardware ? "prefer-hardware" : "no-preference" });
    } catch {
      if (this.hardware) {
        this.hardware = false;
        this.createDecoder();
      } else this.cb.onError?.("系统无法解码这台手机的视频");
    }
  }

  close() {
    this.closed = true;
    this.disconnect();
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
