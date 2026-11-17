import { useEffect, useRef, useState } from "react";
import { control, ControlMsg, KEY } from "../lib/api";
import { DeviceStream, StreamMeta } from "../lib/stream";

interface Props {
  serial: string;
  /** Devices that receive this screen's input (itself, plus others when sync control is on). */
  targets: () => string[];
  keyboard?: boolean;
  className?: string;
  onMeta?: (m: StreamMeta) => void;
}

/** Map a pointer position to 0..1 coords inside the letterboxed video (object-fit: contain). */
function normPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number) {
  const r = canvas.getBoundingClientRect();
  const vw = canvas.width || 1;
  const vh = canvas.height || 1;
  const scale = Math.min(r.width / vw, r.height / vh);
  const cw = vw * scale;
  const ch = vh * scale;
  const ox = r.left + (r.width - cw) / 2;
  const oy = r.top + (r.height - ch) / 2;
  return { x: (clientX - ox) / cw, y: (clientY - oy) / ch };
}

export function DeviceScreen({ serial, targets, keyboard, className, onMeta }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"connecting" | "live" | "error" | "ended">("connecting");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const down = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current!;
    setStatus("connecting");
    const s = new DeviceStream(serial, canvas, {
      onMeta: (m) => onMeta?.(m),
      onSize: () => setStatus("live"),
      onError: (msg) => {
        setError(msg);
        setStatus("error");
      },
      onEnded: () => setStatus((st) => (st === "error" ? st : "ended")),
    });
    return () => s.close();
  }, [serial, retry]);

  const send = (m: ControlMsg) => control.send(targets(), m);

  const onPointer = (a: 0 | 1 | 2) => (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 && a === 0) return;
    if (a === 2 && !down.current) return;
    if (a === 0) {
      down.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      if (keyboard) e.currentTarget.focus();
    }
    if (a === 1) {
      if (!down.current) return;
      down.current = false;
    }
    const p = normPoint(e.currentTarget, e.clientX, e.clientY);
    send({ t: "touch", a, x: p.x, y: p.y });
  };

  const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const p = normPoint(e.currentTarget, e.clientX, e.clientY);
    const unit = e.deltaMode === 1 ? 1 : 100;
    send({ t: "scroll", x: p.x, y: p.y, dx: -e.deltaX / unit, dy: -e.deltaY / unit });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!keyboard || e.metaKey || e.ctrlKey) return;
    const map: Record<string, number> = { Backspace: KEY.DEL, Enter: KEY.ENTER, Home: KEY.HOME };
    if (e.key === "Escape") send({ t: "back" });
    else if (map[e.key]) send({ t: "key", code: map[e.key] });
    else if (e.key.length === 1) send({ t: "text", text: e.key });
    else return;
    e.preventDefault();
  };

  // IME / paste: deliver composed text in one go.
  const onPaste = (e: React.ClipboardEvent) => {
    const text = e.clipboardData.getData("text");
    if (keyboard && text) {
      send({ t: "text", text });
      e.preventDefault();
    }
  };

  return (
    <div className={`screen ${className ?? ""}`}>
      <canvas
        ref={canvasRef}
        tabIndex={keyboard ? 0 : -1}
        onPointerDown={onPointer(0)}
        onPointerMove={onPointer(2)}
        onPointerUp={onPointer(1)}
        onPointerCancel={onPointer(1)}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onContextMenu={(e) => {
          e.preventDefault();
          send({ t: "back" });
        }}
      />
      {status !== "live" && (
        <div className="screen-overlay">
          {status === "connecting" && <span>连接中…</span>}
          {status === "error" && <span className="err" title={error}>投屏失败：{error}</span>}
          {status === "ended" && <span>已断开</span>}
          {status !== "connecting" && <button onClick={() => setRetry((r) => r + 1)}>重连</button>}
        </div>
      )}
    </div>
  );
}
