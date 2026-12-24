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

/** How the connection reaches the computer, from the candidate pair the browser picked (`getStats`). */
export type Route = "lan" | "direct" | "relay";
export const ROUTE_TEXT: Record<Route, string> = { lan: "局域网直连", direct: "直连", relay: "经中转" };

/** The fields of an `RTCStats` entry this file reads (the report's own entries are typed `any`). */
interface Stat {
  id: string;
  type: string;
  selectedCandidatePairId?: string;
  selected?: boolean;
  nominated?: boolean;
  state?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
  address?: string;
  ip?: string;
}
type Candidate = Pick<Stat, "candidateType" | "address" | "ip">;

const PRIVATE_ADDRESS = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|fd)/i;

/** The pair is the one the connection actually uses. Both ends on private addresses = the same network. */
export function routeOf(local: Candidate, remote: Candidate): Route {
  if (local.candidateType === "relay" || remote.candidateType === "relay") return "relay";
  const a = local.address ?? local.ip ?? "", b = remote.address ?? remote.ip ?? "";
  return PRIVATE_ADDRESS.test(a) && PRIVATE_ADDRESS.test(b) ? "lan" : "direct";
}

async function selectedRoute(pc: RTCPeerConnection): Promise<Route | null> {
  const stats = await pc.getStats();
  const byId = new Map<string, Stat>();
  let pairId: string | undefined;
  stats.forEach((s: Stat) => {
    byId.set(s.id, s);
    if (s.type === "transport" && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
  });
  let pair = pairId ? byId.get(pairId) : undefined;
  if (!pair) stats.forEach((s: Stat) => { if (s.type === "candidate-pair" && (s.selected || (s.nominated && s.state === "succeeded"))) pair = s; });
  const local = pair?.localCandidateId ? byId.get(pair.localCandidateId) : undefined;
  const remote = pair?.remoteCandidateId ? byId.get(pair.remoteCandidateId) : undefined;
  return local && remote ? routeOf(local, remote) : null;
}

/**
 * A phone's screen, full screen, with the same touch the computer's window has once you hold the phone.
 * `control`: you have taken it over, so touches are sent; otherwise it is only a picture.
 */
export function Live({ phoneId, name, control, release, onClose }: { release?: React.ReactNode; phoneId: string; name: string; control: boolean; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const channel = useRef<RTCDataChannel | null>(null);
  const controlRef = useRef(control);
  controlRef.current = control;
  const [state, setState] = useState<State>("connecting");
  const [err, setErr] = useState<string | null>(null);
  const [route, setRoute] = useState<Route | null>(null);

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
        if (conn.connectionState === "connected") { setState("live"); void selectedRoute(conn).then((r) => { if (!closed) setRoute(r); }).catch(() => {}); }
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
        <span className="m-live-name">{name}{control ? " · 你在操作" : " · 只看"}{route ? ` · ${ROUTE_TEXT[route]}` : ""}</span>
        <button className="m-btn" onClick={repaint} disabled={state !== "live"}>刷新画面</button>
        {control && <button className="m-btn" onClick={() => send({ t: "back" })} disabled={state !== "live"}>返回</button>}
        {release}
        <button className="m-btn" onClick={onClose}>关闭</button>
      </div>
      {state === "connecting" && <div className="m-live-note">连接画面中…</div>}
      {state === "failed" && <div className="m-live-note err">{err ?? "连不上画面"}<br /><span>手机和电脑要在同一个 Wi-Fi，或者电脑配置了 TURN（LOOP_ICE_SERVERS）</span></div>}
    </div>
  );
}
