import { useEffect, useRef, useState } from "react";
import { loop } from "../loop/api";
import { words } from "./Toast";

/** One input message for the computer, as the data channel carries it (`loop-rtc`'s `Input`). */
export type LiveInput =
  | { t: "touch"; a: 0 | 1 | 2; x: number; y: number }
  | { t: "scroll"; x: number; y: number; dx: number; dy: number }
  | { t: "key"; code: number }
  | { t: "back" }
  | { t: "keyFrame" };

/** Where a point of the screen lands inside a `object-fit: contain` video, as 0..1 of the phone's own picture; null outside it. */
export function pointInVideo(clientX: number, clientY: number, box: DOMRect, vw: number, vh: number): { x: number; y: number } | null {
  if (!vw || !vh || !box.width || !box.height) return null;
  const scale = Math.min(box.width / vw, box.height / vh);
  const w = vw * scale, h = vh * scale;
  const left = box.left + (box.width - w) / 2, top = box.top + (box.height - h) / 2;
  const x = (clientX - left) / w, y = (clientY - top) / h;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

/** Wait until ICE gathering is done: the offer then carries every address, so signaling is one round trip. */
function gathered(pc: RTCPeerConnection, ms = 4000): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((res) => {
    const done = () => { pc.removeEventListener("icegatheringstatechange", on); clearTimeout(t); res(); };
    const on = () => { if (pc.iceGatheringState === "complete") done(); };
    const t = setTimeout(done, ms);
    pc.addEventListener("icegatheringstatechange", on);
  });
}

type State = "connecting" | "live" | "failed";

/**
 * A phone's screen, full screen, with the same touch the computer's window has once you hold the phone.
 * `control`: you have taken it over, so touches are sent; otherwise it is only a picture.
 */
export function Live({ phoneId, name, control, onClose }: { phoneId: string; name: string; control: boolean; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const channel = useRef<RTCDataChannel | null>(null);
  const controlRef = useRef(control);
  controlRef.current = control;
  const [state, setState] = useState<State>("connecting");
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let closed = false;
    let pc: RTCPeerConnection | null = null;
    (async () => {
      // The servers first: the connection has to be built with them, or it gathers no relay address.
      const ice = await loop.rtcIce();
      if (closed) return;
      const conn = new RTCPeerConnection({ iceServers: ice.iceServers, iceTransportPolicy: ice.relayOnly ? "relay" : "all" });
      pc = conn;
      conn.addTransceiver("video", { direction: "recvonly" });
      channel.current = conn.createDataChannel("input");
      conn.ontrack = (e) => { const v = video.current; if (v) { v.srcObject = e.streams[0] ?? new MediaStream([e.track]); void v.play().catch(() => {}); } };
      conn.onconnectionstatechange = () => {
        if (closed) return;
        if (conn.connectionState === "connected") setState("live");
        if (conn.connectionState === "failed" || conn.connectionState === "disconnected") { setState("failed"); setErr("画面断了"); }
      };
      await conn.setLocalDescription(await conn.createOffer());
      await gathered(conn);
      if (closed || !conn.localDescription) return;
      const answer = await loop.rtcOpen(phoneId, JSON.stringify(conn.localDescription));
      if (closed) return;
      await conn.setRemoteDescription(JSON.parse(answer));
    })().catch((e) => { if (!closed) { setState("failed"); setErr(words(e)); } });
    return () => {
      closed = true;
      channel.current = null;
      pc?.close();
      void loop.rtcClose().catch(() => {});
    };
  }, [phoneId]);

  const send = (m: LiveInput) => { const dc = channel.current; if (dc && dc.readyState === "open") dc.send(JSON.stringify(m)); };
  // A decoder that stops showing frames can ask for a fresh keyframe.
  const repaint = () => send({ t: "keyFrame" });

  const touch = (a: 0 | 1 | 2) => (e: React.PointerEvent) => {
    if (!controlRef.current) return;
    const v = video.current;
    if (!v) return;
    const p = pointInVideo(e.clientX, e.clientY, v.getBoundingClientRect(), v.videoWidth, v.videoHeight);
    if (a === 0) { if (!p) return; (e.target as Element).setPointerCapture?.(e.pointerId); }
    if (!p && a !== 1) return; // moving off the picture does nothing; lifting always lifts
    send({ t: "touch", a, x: p?.x ?? 0, y: p?.y ?? 0 });
  };

  return (
    <div className="m-live" role="dialog" aria-label={`${name}的画面`}>
      <video ref={video} className="m-live-video" playsInline muted autoPlay
        onPointerDown={touch(0)} onPointerMove={(e) => { if (e.buttons) touch(2)(e); }} onPointerUp={touch(1)} onPointerCancel={touch(1)} />
      <div className="m-live-bar">
        <span className="m-live-name">{name}{control ? " · 你在操作" : " · 只看"}</span>
        <button className="m-btn" onClick={repaint} disabled={state !== "live"}>刷新画面</button>
        {control && <button className="m-btn" onClick={() => send({ t: "back" })} disabled={state !== "live"}>返回</button>}
        <button className="m-btn" onClick={onClose}>关闭</button>
      </div>
      {state === "connecting" && <div className="m-live-note">连接画面中…</div>}
      {state === "failed" && <div className="m-live-note err">{err ?? "连不上画面"}<br /><span>手机和电脑要在同一个 Wi-Fi，或者电脑配置了 TURN（LOOP_ICE_SERVERS）</span></div>}
    </div>
  );
}
