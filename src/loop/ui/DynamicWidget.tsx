import { useEffect, useRef } from "react";

/** Render model-generated visual content away from LOOP's main document. */
export function DynamicWidget({ code }: { code?: string | null }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const current = frame.current;
    if (!current) return;
    const resize = (event: MessageEvent) => {
      if (event.source !== current.contentWindow || event.data?.type !== "dynamic-ui-height") return;
      const height = Number(event.data.height);
      if (Number.isFinite(height)) current.style.height = `${Math.max(180, Math.min(720, height))}px`;
    };
    window.addEventListener("message", resize);
    return () => window.removeEventListener("message", resize);
  }, [code]);
  if (!code?.trim()) return null;
  return <iframe
    ref={frame}
    className="dynamic-widget"
    title="Loop 可视化"
    sandbox="allow-scripts"
    loading="lazy"
    srcDoc={code}
  />;
}
