import { useEffect, useMemo, useRef, useState } from "react";
import replyColors from "../reply-colors.css?raw";
import widgetStyles from "./widget-theme.css?raw";

type Theme = "dark" | "light";

function widgetDocument(code: string, theme: Theme) {
  // Set the theme before the template paints or reads colours to draw a chart.
  return `<!doctype html><html data-widget-theme="${theme === "light" ? "light" : "dark"}">
    <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>${replyColors}${widgetStyles}</style>
    <script>
      window.addEventListener("message", function (event) {
        if (event.source !== parent || event.data?.type !== "loop-widget-context") return;
        const { theme, width } = event.data;
        const root = document.documentElement;
        // Some scaled WebViews report a viewport wider than the actual frame.
        if (Number.isFinite(width) && width > 0) root.style.maxWidth = width + "px";
        if ((theme === "dark" || theme === "light") && root.dataset.widgetTheme !== theme) {
          root.dataset.widgetTheme = theme;
        }
      });
    </script></head><body>${code}</body></html>`;
}

/** Render model-generated visual content away from LOOP's main document. */
export function DynamicWidget({ code, theme }: { code?: string | null; theme: Theme }) {
  if (!code?.trim()) return null;
  return <WidgetFrame code={code} theme={theme} />;
}

function WidgetFrame({ code, theme }: { code: string; theme: Theme }) {
  const frame = useRef<HTMLIFrameElement>(null);
  // Changing srcDoc would discard the user's edits and rerun widget scripts.
  const [initialTheme] = useState(theme);
  const srcDoc = useMemo(() => widgetDocument(code, initialTheme), [code, initialTheme]);
  useEffect(() => {
    const current = frame.current;
    if (!current) return;
    // The sandbox has an opaque origin. Send only presentation data.
    const sync = () => current.contentWindow?.postMessage({
      type: "loop-widget-context", theme, width: current.clientWidth,
    }, "*");
    const observer = new ResizeObserver(sync);
    observer.observe(current);
    current.addEventListener("load", sync);
    sync();
    return () => {
      observer.disconnect();
      current.removeEventListener("load", sync);
    };
  }, [theme]);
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
  return <iframe
    ref={frame}
    className="dynamic-widget"
    title="Loop 可视化"
    sandbox="allow-scripts"
    loading="lazy"
    srcDoc={srcDoc}
  />;
}
