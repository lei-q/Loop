import { useEffect, useRef, useState } from "react";
import { control, ControlMsg } from "../../lib/api";
import { DeviceStream } from "../../lib/stream";

/**
 * Live phone screen. `interactive` sends touches (only while the user has taken over —
 * otherwise the screen is a picture: watching never interferes with Loop).
 */
export function Screen({ serial, interactive = false }: { serial: string; interactive?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"connecting" | "live" | "off">("connecting");
  const down = useRef(false);
  useEffect(() => {
    if (!ref.current) return;
    setState("connecting");
    const s = new DeviceStream(serial, ref.current, {
      onSize: () => setState("live"),
      onError: () => setState("off"),
      // The stream reconnects by itself; show "…" until frames arrive again.
      onEnded: () => setState("connecting"),
    });
    return () => s.close();
  }, [serial]);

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
      {state !== "live" && (
        <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--fg4)", fontSize: 10 }}>
          {state === "connecting" ? "…" : "离线"}
        </div>
      )}
    </>
  );
}
