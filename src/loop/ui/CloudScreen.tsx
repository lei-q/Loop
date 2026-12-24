import { useEffect, useRef, useState } from "react";
import { applyShape } from "../../lib/hub";
import "@vmaos/webrtc-sdk/styles.css";
import { loop } from "../api";

type Sdk = import("@vmaos/webrtc-sdk").WebRtcSdk;
export type CloudState = "connecting" | "live" | "off";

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
  private subs = new Set<(s: CloudState, m?: string) => void>();
  private viewers = 0;
  private interactive = false;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private level = 3; // ClarityLevel: 1 流畅 2 标清 3 高清
  private closed = false;
  private starting = false;

  constructor(private code: string, private onClose: () => void) {
    this.host.style.cssText = "width:100%;height:100%;position:relative";
    // Tickets are single-use: start a moment later so a mount that is undone at once
    // (React StrictMode, fast page switches) never spends one.
    setTimeout(() => this.viewers > 0 && this.connect(), 300);
  }

  private set(s: CloudState, m?: string) {
    this.state = s;
    this.msg = m;
    this.subs.forEach((f) => f(s, m));
  }

  private async connect() {
    if (this.closed || this.starting) return;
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
      const live = () => { if (this.sdk === sdk) { this.attempt = 0; this.set("live"); } };
      const lost = (why: string) => { if (this.sdk === sdk) this.lost(why); };
      sdk.on(WebRtcSdk.EVENTS.CONNECTED, live);
      sdk.on(WebRtcSdk.EVENTS.LOADED_SUCCESS, live);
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
    this.set("off", why);
    if (this.retry) return;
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
    this.host.style.pointerEvents = this.interactive ? "auto" : "none";
    try { this.interactive ? this.sdk?.openIMEKeyboard() : this.sdk?.closeIMEKeyboard(); } catch { /* not ready yet */ }
  }

  subscribe(f: (s: CloudState, m?: string) => void) {
    this.subs.add(f);
    f(this.state, this.msg);
    return () => { this.subs.delete(f); };
  }

  attach() {
    this.viewers++;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }
  detach() {
    this.viewers = Math.max(0, this.viewers - 1);
    if (this.viewers === 0) {
      // Not shown anywhere: keep the link for a while so the next view is instant.
      if (this.host.parentElement) this.host.remove();
      this.idle = setTimeout(() => this.close(), 10 * 60_000);
    }
  }

  private destroySdk() {
    const s = this.sdk;
    this.sdk = null;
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
export function CloudScreen({ code, interactive = false, quality, onOffline }: { code: string; interactive?: boolean; quality?: string; onOffline?: (off: boolean) => void }) {
  const slot = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<CloudState>("connecting");
  useEffect(() => { if (state !== "connecting") onOffline?.(state === "off"); }, [onOffline, state]);
  const [msg, setMsg] = useState<string>();
  useEffect(() => {
    const c = cloudConn(code);
    c.attach();
    // Only one screen shows the live view at a time: the newest one takes it.
    slot.current?.appendChild(c.host);
    const un = c.subscribe((s, m) => { setState(s); setMsg(m); });
    return () => { un(); c.detach(); };
  }, [code]);
  // The player draws the phone in its own shape: read it off the video, so that the frame is that shape and nothing is cut or barred.
  useEffect(() => {
    let w = 0, h = 0;
    const t = setInterval(() => {
      const v = cloudConn(code).host.querySelector("video");
      if (v && v.videoWidth && (v.videoWidth !== w || v.videoHeight !== h)) {
        [w, h] = [v.videoWidth, v.videoHeight];
        applyShape(slot.current?.parentElement ?? null, w, h);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [code]);
  useEffect(() => { cloudConn(code).setQuality(quality); }, [code, quality]);
  useEffect(() => {
    if (!interactive) return;
    const c = cloudConn(code);
    c.setInteractive(true);
    return () => c.setInteractive(false);
  }, [code, interactive]);
  return (
    <>
      <div ref={slot} className="cloud-screen" style={{ position: "absolute", inset: 0 }} />
      {state !== "live" && (
        <div className="scr-st" title={msg}>
          <span>{state === "connecting" ? "连接云机…" : "云机断开，正在重连"}</span>
          {msg && <small>{msg.slice(0, 60)}</small>}
          {state === "off" && <span role="button" tabIndex={0} className="btn sm" onClick={() => cloudConn(code).reconnect()}>立即重连</span>}
        </div>
      )}
    </>
  );
}
