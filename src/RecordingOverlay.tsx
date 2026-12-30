import { useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";

export function RecordingOverlay() {
  const [rect, setRect] = useState({ x: 0, y: 0, w: 1, h: 1 });
  useEffect(() => {
    let stop = () => {};
    void getCurrentWebview().listen<{ x: number; y: number; w: number; h: number }>("recording-overlay-rect", (event) => {
      setRect(event.payload);
    }).then((unlisten) => { stop = unlisten; });
    return () => stop();
  }, []);
  return (
    <div style={{ position: "fixed", inset: 0, background: "transparent", pointerEvents: "none" }} aria-label="录制范围提示">
      <div
        style={{
          position: "absolute",
          left: `${rect.x * 100}%`,
          top: `${rect.y * 100}%`,
          width: `${rect.w * 100}%`,
          height: `${rect.h * 100}%`,
          boxSizing: "border-box",
          border: "3px dashed rgba(255, 73, 73, 0.9)",
          boxShadow: "0 0 0 1px rgba(255, 255, 255, 0.75), inset 0 0 28px rgba(255, 73, 73, 0.18)",
        }}
      />
      <div
        style={{
          position: "absolute",
          top: 16,
          left: 18,
          padding: "4px 8px",
          borderRadius: 4,
          background: "rgba(155, 20, 20, 0.82)",
          color: "white",
          fontSize: 12,
        }}
      >
        录制范围
      </div>
    </div>
  );
}
