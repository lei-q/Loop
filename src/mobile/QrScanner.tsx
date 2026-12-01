import { useEffect, useRef } from "react";
import { cameraProblem, type CameraProblem, decodeFrame, openCamera } from "./scan";

/**
 * The camera picture, full screen, decoded about eight times a second. Calls `onText` for each different
 * QR code it reads (a code that stays in view is reported once) and `onProblem` if the camera cannot be used.
 */
export function QrScanner({ onText, onProblem }: { onText: (text: string) => void; onProblem: (p: CameraProblem, detail?: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  // The callbacks change on every render of the parent; the loop must not restart for that.
  const cb = useRef({ onText, onProblem });
  cb.current = { onText, onProblem };

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = "";
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const tick = () => {
      const v = video.current;
      if (stopped || !v || !ctx) return;
      if (v.readyState >= 2 && v.videoWidth > 0) {
        // Decode at most 960 px wide: sharp enough for a dense code, cheap enough to keep up.
        const w = Math.min(v.videoWidth, 960);
        const h = Math.round((v.videoHeight * w) / v.videoWidth);
        canvas.width = w; canvas.height = h;
        ctx.drawImage(v, 0, 0, w, h);
        const text = decodeFrame(ctx.getImageData(0, 0, w, h));
        if (text && text !== last) { last = text; cb.current.onText(text); }
        else if (!text) last = "";
      }
      timer = setTimeout(tick, 120);
    };

    openCamera().then((s) => {
      if (stopped) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      const v = video.current;
      if (v) { v.srcObject = s; void v.play().catch(() => {}); }
      tick();
    }).catch((e) => { if (!stopped) cb.current.onProblem(cameraProblem(e), String(e)); });

    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return <video ref={video} className="m-scan-video" playsInline muted autoPlay />;
}
