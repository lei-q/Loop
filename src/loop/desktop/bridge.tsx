import { useEffect, useRef, useState } from "react";
import { emitTo, TauriEvent } from "@tauri-apps/api/event";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { titles, type Panel } from "./layout";
import { frameless } from "../windowFrame";

type Envelope<A> = { type: "failed"; reason: string } | { type: "ready" | "visible" } | { type: "action"; action: A };
const stateEvent = "loop://surface-state";
export const resetEvent = "loop://surface-reset";

function post<A>(payload: Envelope<A>) {
  return emitTo("main", getCurrentWindow().label, payload);
}
export function dispatch<A>(action: A) {
  void post({ type: "action", action });
}
export function useSurfaceState<S>() {
  const [state, set] = useState<S>();
  useEffect(() => {
    let dead = false;
    const listen = getCurrentWindow().listen<S>(stateEvent, (e) => {
      if (!dead) set(e.payload);
    });
    void listen.then(() => {
      if (!dead) void post({ type: "ready" });
    });
    return () => {
      dead = true;
      void listen.then((off) => off());
    };
  }, []);
  return state;
}
export function surfaceFailed(error: unknown) {
  console.error(error);
  void post({ type: "failed", reason: String(error) });
}
export function surfacePainted() {
  void post({ type: "visible" });
}

type Props<S, A> = {
  panel: Panel;
  state: S;
  act: (a: A) => void;
  close: () => void;
  fail: (error: unknown) => void;
  shown?: () => void;
  reveal?: number;
};

// A unique label keeps messages from a closing webview away from its successor.
// Wait for layout and React commit before showing a child or hiding the workbench.
export function WindowHost<S, A>(props: Props<S, A>) {
  const latest = useRef(props);
  latest.current = props;
  const connected = useRef<WebviewWindow | null>(null);
  const snapshot = JSON.stringify(props.state);
  useEffect(() => {
    const { panel } = latest.current;
    const label = (panel === "phone" ? "phone-pip-" : "canvas-") + crypto.randomUUID();
    let disposed = false,
      created = false,
      visible = false;
    let child: WebviewWindow | undefined;
    const fail = (e: unknown) => {
      if (disposed) return;
      latest.current.fail(e);
    };
    const timer = setTimeout(() => fail("窗口启动超时，请重试"), 15000);
    const events = getCurrentWindow().listen<Envelope<A>>(label, ({ payload }) => {
      if (disposed || !child) return;
      if (payload.type === "failed") return fail(payload.reason);
      if (payload.type === "action") return latest.current.act(payload.action);
      if (payload.type === "ready") {
        connected.current = child;
        void emitTo(label, stateEvent, latest.current.state).catch(fail);
      } else if (!visible) {
        visible = true;
        clearTimeout(timer);
        void child
          .show()
          .then(() => {
            if (!disposed) latest.current.shown?.();
          })
          .catch(fail);
      }
    });
    const open = async () => {
      await events;
      if (disposed) return;
      const monitor = await currentMonitor();
      if (disposed) return;
      const area = monitor?.workArea;
      const origin =
        area && monitor
          ? {
              x: Math.round((area.position.x + area.size.width / 2) / monitor.scaleFactor),
              y: Math.round((area.position.y + area.size.height / 2) / monitor.scaleFactor),
            }
          : { center: true };
      const win = new WebviewWindow(label, {
        url: "index.html",
        title: "Loop · " + titles[panel],
        ...origin,
        width: 100,
        height: 100,
        ...frameless,
        resizable: false,
        maximizable: false,
        minimizable: false,
        transparent: !/Mac/.test(navigator.platform),
        acceptFirstMouse: true,
        shadow: false,
        focus: false,
        alwaysOnTop: true,
        visible: false,
        skipTaskbar: true,
      });
      child = win;
      void win.once("tauri://error", (e) => fail(e.payload));
      void win.once("tauri://created", () => {
        created = true;
        if (disposed) void win.destroy();
      });
      void win.once(TauriEvent.WINDOW_DESTROYED, () => {
        created = false;
        if (!disposed) latest.current.close();
      });
    };
    void open().catch(fail);
    return () => {
      disposed = true;
      clearTimeout(timer);
      connected.current = null;
      void events.then((off) => off()).catch(() => {});
      if (created) void child?.destroy().catch(() => {});
    };
  }, []);
  useEffect(() => {
    if (connected.current) void emitTo(connected.current.label, stateEvent, latest.current.state);
  }, [snapshot]);
  useEffect(() => {
    const win = connected.current;
    if (win && props.reveal) {
      void win.setFocus().catch(() => {});
    }
  }, [props.reveal]);
  return null;
}
