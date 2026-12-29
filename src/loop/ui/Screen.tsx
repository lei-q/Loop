import { useEffect, useRef, useState } from "react";
import { control, ControlMsg } from "../../lib/api";
import { loop } from "../api";
import { Icon } from "./icons";
import { FeedState, reconnect, watch } from "../../lib/hub";
import { CloudScreen } from "./CloudScreen";

/**
 * Live phone screen. `interactive` sends touches (only while the user has taken over —
 * otherwise the screen is a picture: watching never interferes with Loop).
 */
export function Screen(props: { serial: string; interactive?: boolean; thumb?: number; cloud?: string | null; quality?: string; onHelp?: () => void; onOffline?: (off: boolean) => void }) {
  // Cloud phones show their big screen over WebRTC; thumbnails use the adb tunnel like any phone.
  if (props.cloud && !props.thumb) return <CloudScreen key={props.cloud} preview={<AdbScreen key={props.serial} serial={props.serial} thumb={3000} />} code={props.cloud} interactive={props.interactive} quality={props.quality} onOffline={props.onOffline} />;
  return <AdbScreen key={props.serial} {...props} />;
}

function AdbScreen({ serial, interactive = false, thumb = 0, onHelp, onOffline }: { serial: string; interactive?: boolean; thumb?: number; onHelp?: () => void; onOffline?: (off: boolean) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<FeedState>("connecting");
  const [msg, setMsg] = useState<string | undefined>();
  const [slow, setSlow] = useState(false);
  const [dark, setDark] = useState(false);
  useEffect(() => { onOffline?.(state === "off"); }, [onOffline, state]);
  const down = useRef(false);
  useEffect(() => {
    if (!ref.current) return;
    setState("connecting");
    // Shared per phone (see lib/hub): the last frame shows at once, even on a still screen.
    // `thumb` > 0: a thumbnail refreshed every `thumb` ms (the dock).
    return watch(serial, ref.current, (s, m) => { setState(s === "ended" ? "connecting" : s); setMsg(m); }, thumb);
  }, [serial, thumb]);
  // Still not live after 8 s: offer a manual reconnect (it also keeps retrying by itself).
  useEffect(() => {
    setSlow(false);
    if (state === "live") return;
    const t = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(t);
  }, [state]);

  // An all-black picture is a phone whose screen went off, not a broken feed: say so (a few
  // seconds of black in a row, so a black frame between two screens doesn't flash the notice).
  useEffect(() => {
    setDark(false);
    if (state !== "live" || thumb) return;
    const probe = document.createElement("canvas");
    probe.width = probe.height = 16;
    const g = probe.getContext("2d", { willReadFrequently: true });
    if (!g) return;
    let n = 0;
    const t = setInterval(() => {
      const c = ref.current;
      if (document.hidden || !c || !c.width || !c.height) return;
      try {
        g.drawImage(c, 0, 0, 16, 16);
        const px = g.getImageData(0, 0, 16, 16).data;
        let max = 0;
        for (let i = 0; i < px.length; i += 4) max = Math.max(max, px[i], px[i + 1], px[i + 2]);
        n = max < 10 ? n + 1 : 0;
        setDark(n >= 2);
      } catch {
        /* a canvas that can't be read: no notice */
      }
    }, 1500);
    return () => clearInterval(t);
  }, [state, thumb, serial]);

  const wake = (e: React.MouseEvent) => {
    e.stopPropagation();
    loop.phonePower(serial).catch(() => {});
  };
  const send = (m: ControlMsg) => control.send([serial], m);
  const norm = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = e.currentTarget;
    const r = c.getBoundingClientRect();
    const scale = Math.min(r.width / (c.width || 1), r.height / (c.height || 1));
    const w = (c.width || 1) * scale;
    const h = (c.height || 1) * scale;
    return { x: (e.clientX - r.left - (r.width - w) / 2) / w, y: (e.clientY - r.top - (r.height - h) / 2) / h };
  };
  const ptr = (a: 0 | 1 | 2) => (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    if (a === 0) {
      down.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    } else if (!down.current) return;
    if (a === 1) down.current = false;
    const p = norm(e);
    send({ t: "touch", a, x: p.x, y: p.y });
  };
  return (
    <>
      <canvas
        ref={ref}
        style={{ cursor: interactive ? "pointer" : "default" }}
        onPointerDown={ptr(0)}
        onPointerMove={ptr(2)}
        onPointerUp={ptr(1)}
        onContextMenu={(e) => {
          e.preventDefault();
          if (interactive) send({ t: "back" });
        }}
        onWheel={(e) => {
          if (!interactive) return;
          const r = e.currentTarget.getBoundingClientRect();
          send({ t: "scroll", x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, dx: 0, dy: -e.deltaY / 100 });
        }}
      />
      {state === "live" && dark && !thumb && (
        <div className="scr-st scr-off">
          <span>手机屏幕熄灭了（不是故障）</span>
          {interactive
            ? <span role="button" tabIndex={0} className="btn sm" onClick={wake}>点亮屏幕</span>
            : <small>想自己看或操作：点「接管」，再点亮屏幕</small>}
        </div>
      )}
      {state !== "live" && (
        <div className="scr-st" title={msg}>
          <span>{state === "connecting" ? (slow ? "连不上" : "连接中…") : "离线"}</span>
          {(slow || state === "off") && !thumb && msg && <small>{msg.slice(0, 60)}</small>}
          {(slow || state === "off") && (
            <span role="button" tabIndex={0} className="btn sm" onClick={(e) => { e.stopPropagation(); setSlow(false); reconnect(serial); }}>{thumb ? <Icon name="refresh" size={15}/> : "重连"}</span>
          )}
          {(slow || state === "off") && !thumb && onHelp && (
            <span role="button" tabIndex={0} className="btn sm gh" onClick={(e) => { e.stopPropagation(); onHelp(); }}>连接排查</span>
          )}
        </div>
      )}
    </>
  );
}
