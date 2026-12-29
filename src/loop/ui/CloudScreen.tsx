import { useEffect, useRef, useState } from "react";
import { applyShape } from "../../lib/hub";
import "@vmaos/webrtc-sdk/styles.css";
import { loop } from "../api";

type Sdk = import("@vmaos/webrtc-sdk").WebRtcSdk;
type Viewer = {
  slot: HTMLDivElement;
  interactive: boolean;
  quality?: string;
  update: (state: CloudState, message?: string) => void;
};
export type CloudState = "connecting" | "live" | "off" | "shared";

/**
 * One WebRTC connection per cloud phone for the whole app (like lib/hub for scrcpy phones).
 * The SDK renders into a detached host element; whichever screen shows the phone adopts that
 * element, so switching pages or opening the picture-in-picture moves the live view instead of
 * reconnecting (each connection costs a one-time ticket and ~5 s). It is torn down only after
 * nobody has shown the phone for 10 minutes, and reconnects by itself if the link drops.
 */
class CloudConn {
  host = document.createElement("div");
  sdk: Sdk | null = null;
  state: CloudState = "connecting";
  msg?: string;
  private viewers = new Set<Viewer>();
  private owner?: Viewer;
  private monitor?: ReturnType<typeof setInterval>;
  private waitingSince = 0;
  private loaded = false;
  private interactive = false;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private level = 3; // ClarityLevel: 1 流畅 2 标清 3 高清
  private closed = false;
  private starting = false;

  constructor(private code: string, private onClose: () => void) {
    this.host.style.cssText = "width:100%;height:100%;position:relative";
  }

  private set(s: CloudState, m?: string) {
    this.state = s;
    this.msg = m;
    this.applyInteractive();
    this.owner?.update(s, m);
  }

  // A signalling handshake doesn't guarantee the player has a picture.
  private checkPicture = () => {
    if (!this.owner?.slot.isConnected || document.hidden || !this.sdk) return;
    const video = this.host.querySelector("video");
    if (video?.paused && video.srcObject) void video.play().catch(() => {});
    const canvas = this.host.querySelector("canvas.webrtc-remote-view");
    const ready = video
      ? video.readyState >= 2 && !video.paused && video.videoWidth && video.videoHeight
      : canvas && this.loaded;
    if (ready) {
      this.waitingSince = 0;
      if (this.state !== "live") {
        this.attempt = 0;
        this.set("live");
      }
    } else {
      if (this.state === "live") this.set("connecting");
      this.waitingSince ||= Date.now();
      if (Date.now() - this.waitingSince > 15000) this.lost("云机画面加载超时");
    }
  };

  private async connect() {
    if (!this.owner || this.closed || this.starting) return;
    this.starting = true;
    this.set("connecting");
    try {
      const [{ WebRtcSdk }, t] = await Promise.all([import("@vmaos/webrtc-sdk"), loop.cloudTicket(this.code)]);
      if (this.closed) return;
      this.destroySdk();
      const mount = document.createElement("div");
      mount.style.cssText = "width:100%;height:100%";
      this.host.replaceChildren(mount);
      const sdk = new WebRtcSdk({
        mountedElement: mount,
        connectConfig: {
          signalServerUrl: t.signalServerUrl,
          roomId: t.roomId,
          token: t.token,
          hostTurn: t.turnServerUris ?? [],
          spareTurn: [],
          signAgain: false,
          enableLogger: localStorage.getItem("loop-webrtc-debug") === "1",
        },
        enabledIMEKeyboard: true,
        remoteViewBackgroundColor: "#000",
      });
      this.sdk = sdk;
      this.waitingSince = Date.now();
      const lost = (why: string) => { if (this.sdk === sdk) this.lost(why); };
      sdk.on(WebRtcSdk.EVENTS.LOADED_SUCCESS, () => {
        if (this.sdk !== sdk) return;
        this.loaded = true;
        this.checkPicture();
      });
      sdk.on(WebRtcSdk.EVENTS.ERROR, (e: any) => lost(`${e?.message ?? e?.description ?? "连接出错"}${e?.code ? `（${e.code}）` : ""}`));
      sdk.on(WebRtcSdk.EVENTS.STOP_CONNECT, (e: any) => lost(`连接已断开${e?.code ? `（${e.code}）` : ""}`));
      sdk.on(WebRtcSdk.EVENTS.LOADED_FAILURE, () => lost("画面加载失败"));
      sdk.init();
      sdk.disableAudio();
      sdk.on(WebRtcSdk.EVENTS.CONNECTED, () => { try { sdk.changeLevel(this.level); } catch { /* ignore */ } });
      this.applyInteractive();
    } catch (e) {
      this.lost(String(e));
    } finally {
      this.starting = false;
    }
  }

  /** Dropped: reconnect with backoff (2 s, 4 s, … up to 30 s), with a fresh ticket. */
  private lost(why: string) {
    if (this.closed) return;
    this.destroySdk();
    this.set("off", why);
    if (!this.owner || this.retry) return;
    const wait = Math.min(30_000, 2000 * 2 ** this.attempt++);
    this.retry = setTimeout(() => { this.retry = null; this.connect(); }, wait);
  }

  reconnect() {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.attempt = 0;
    this.connect();
  }

  /** 投屏清晰度: hd / sd / smooth → SDK clarity level. */
  setQuality(q: string | undefined) {
    const lv = q === "smooth" ? 1 : q === "sd" ? 2 : 3;
    if (lv === this.level) return;
    this.level = lv;
    try { this.sdk?.changeLevel(lv); } catch { /* applied on next connect */ }
  }

  /** Touch / keyboard only while the user has taken the phone over. */
  setInteractive(on: boolean) {
    this.interactive = on;
    this.applyInteractive();
  }
  private applyInteractive() {
    const enabled = this.interactive && this.state === "live";
    this.host.style.pointerEvents = enabled ? "auto" : "none";
    try { enabled ? this.sdk?.openIMEKeyboard() : this.sdk?.closeIMEKeyboard(); } catch { /* not ready yet */ }
  }

  configure(view: Viewer) {
    if (this.owner !== view) return;
    this.setQuality(view.quality);
    this.setInteractive(view.interactive);
  }

  private show(view: Viewer) {
    this.owner?.update("shared");
    this.owner = view;
    view.slot.appendChild(this.host);
    this.configure(view);
    this.waitingSince = 0;
    this.checkPicture();
    view.update(this.state, this.msg);
    // Defer single-use tickets, but re-arm on every return to an idle connection.
    if (!this.sdk && !this.starting && !this.retry) {
      this.retry = setTimeout(() => { this.retry = null; void this.connect(); }, 300);
    }
    this.monitor ??= setInterval(this.checkPicture, 500);
  }

  attach(view: Viewer) {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.viewers.add(view);
    this.show(view);
    return () => {
      this.viewers.delete(view);
      if (this.owner !== view) return;
      this.owner = undefined;
      const previous = Array.from(this.viewers).pop();
      if (previous) return this.show(previous);
      clearInterval(this.monitor);
      this.monitor = undefined;
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
      this.setInteractive(false);
      this.host.remove();
      this.idle = setTimeout(() => this.close(), 10 * 60_000);
    };
  }

  private destroySdk() {
    const s = this.sdk;
    this.sdk = null;
    this.loaded = false;
    try { s?.destroy(); } catch { /* already gone */ }
  }

  close() {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.destroySdk();
    this.host.remove();
    this.onClose();
  }
}

const conns = new Map<string, CloudConn>();

function cloudConn(code: string): CloudConn {
  let c = conns.get(code);
  if (!c) {
    c = new CloudConn(code, () => conns.delete(code));
    conns.set(code, c);
  }
  return c;
}

/** The SDK of a connected cloud phone (for 返回 / 主页 / 多任务), if any. */
export function cloudSdk(code: string | null | undefined) {
  return code ? conns.get(code)?.sdk ?? null : null;
}

/**
 * Live screen of a vmaos cloud phone. Shares the phone's one connection; `interactive` = the
 * user has taken over (touch and keyboard go to the phone), otherwise it is a picture only.
 */
export function CloudScreen({ code, interactive = false, quality, onOffline, preview }: { code: string; preview?: React.ReactNode; interactive?: boolean; quality?: string; onOffline?: (off: boolean) => void }) {
  const slot = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<CloudState>("connecting");
  useEffect(() => { onOffline?.(state === "off"); }, [onOffline, state]);
  const [msg, setMsg] = useState<string>();
  const viewer = useRef<Viewer | null>(null);
  useEffect(() => {
    if (!slot.current) return;
    const view: Viewer = { slot: slot.current, interactive: false, update: (s, m) => { setState(s); setMsg(m); } };
    viewer.current = view;
    const detach = cloudConn(code).attach(view);
    return () => { viewer.current = null; detach(); };
  }, [code]);
  useEffect(() => {
    const view = viewer.current;
    if (view) cloudConn(code).configure(Object.assign(view, { quality, interactive }));
  }, [code, quality, interactive]);
  // The player draws the phone in its own shape: read it off the video, so that the frame is that shape and nothing is cut or barred.
  useEffect(() => {
    let w = 0, h = 0;
    const t = setInterval(() => {
      const v = slot.current?.querySelector("video");
      if (v && v.videoWidth && (v.videoWidth !== w || v.videoHeight !== h)) {
        [w, h] = [v.videoWidth, v.videoHeight];
        applyShape(slot.current?.parentElement ?? null, w, h);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [code]);
  return (
    <>
      <div ref={slot} className="cloud-screen" style={{ position: "absolute", inset: 0, opacity: state === "live" ? 1 : 0 }} />
      {state !== "live" && (
        <>
          {preview}
          <div className="scr-st" title={msg} style={preview ? { top: "auto", bottom: 0 } : undefined}>
            <span>{state === "shared" ? "仅预览，主画面在另一窗口" : state === "connecting" ? "连接云机…" : "云机断开，正在重连"}</span>
            {msg && <small>{msg.slice(0, 60)}</small>}
            {state === "off" && <span role="button" tabIndex={0} className="btn sm" onClick={() => cloudConn(code).reconnect()}>立即重连</span>}
          </div>
        </>
      )}
    </>
  );
}
