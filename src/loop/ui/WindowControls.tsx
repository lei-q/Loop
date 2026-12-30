import { useEffect, useState, type MouseEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "./icons";
import { nativeLights } from "../windowFrame";
import "./windowControls.css";

function report(error: unknown) {
  console.warn("窗口操作失败", error);
}

export function dragWindow(e: MouseEvent) {
  if (e.button !== 0 || e.defaultPrevented || (e.target as Element).closest(
    "button, input, textarea, select, label, a, summary, [role=button], [contenteditable], [data-nodrag]"
  )) return;
  const win = getCurrentWindow();
  if (e.detail === 2 && win.label === "login") return;
  void (e.detail === 2 ? win.toggleMaximize() : win.startDragging()).catch(report);
}

function captionWindow() {
  const preview = import.meta.env.DEV && "__mockEmit" in window && new URLSearchParams(location.search).get("frame") === "windows";
  if (!preview && !isTauri()) return null;
  const win = getCurrentWindow();
  if (!preview && nativeLights && win.label !== "login") return null;
  return win;
}

export function WindowControls({ standalone = false, inline = false }: { standalone?: boolean; inline?: boolean }) {
  const [win] = useState(captionWindow);
  const fixedSize = win?.label === "login";
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!win || fixedSize) return;
    // Window snapping, keyboard shortcuts and double clicks also change the caption.
    let revision = 0;
    const sync = () => {
      const id = ++revision;
      void win.isMaximized().then(value => {
        if (id === revision) setMaximized(value);
      }).catch(report);
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("focus", sync);
    return () => {
      revision++;
      window.removeEventListener("resize", sync);
      window.removeEventListener("focus", sync);
    };
  }, [win, fixedSize]);
  if (!win) return null;
  const toggle = maximized ? "还原窗口" : "最大化窗口";
  const close = win.label === "main" ? "关闭窗口" : "关闭";
  const hint = win.label === "main" ? "关闭窗口，Loop 将在托盘继续运行" : fixedSize ? "关闭登录窗口" : "关闭阅读窗口";
  return <div className={`window-controls${standalone ? " standalone" : ""}${inline ? " inline" : ""}`}
    role="group" aria-label="窗口控制" onMouseDown={inline ? undefined : dragWindow}>
    <button type="button" aria-label="最小化窗口" title="最小化窗口" onClick={() => win.minimize().catch(report)}>
      <Icon name="minimize" size={17} />
    </button>
    {!fixedSize && <button type="button" aria-label={toggle} title={toggle} onClick={() => win.toggleMaximize().catch(report)}>
      <Icon name={maximized ? "restore" : "maximize"} size={17} />
    </button>}
    <button type="button" className="window-close" aria-label={close} title={hint}
      onClick={() => win.close().catch(report)}>
      <Icon name="close" size={18} />
    </button>
  </div>;
}

function readTheme() {
  return localStorage.getItem("loop-theme") === "light" ? "light" : "dark";
}

export function useWindowTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === "loop-theme") setTheme(readTheme());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return theme;
}

export function LoginBar() {
  const theme = useWindowTheme();
  return <div className={"loop login-window " + theme}>
    <header className="login-window-bar" onMouseDown={dragWindow}>
      <span>登录 Loop 账号</span>
      <WindowControls inline />
    </header>
  </div>;
}
