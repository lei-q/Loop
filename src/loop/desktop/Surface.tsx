import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { LogicalPosition, LogicalSize } from "@tauri-apps/api/dpi";
import {
  availableMonitors,
  cursorPosition,
  currentMonitor,
  getCurrentWindow,
  PhysicalPosition,
  PhysicalSize,
  type Monitor,
} from "@tauri-apps/api/window";
import { edges, type Bounds, type Edge } from "../ui/pipGeometry";
import { observePhone } from "../ui/measurePhone";
import {
  canFold,
  fitPhone,
  hoverDelay,
  inPoints,
  keyOf,
  leaveDelay,
  movePanel,
  readLayout,
  reserveTab,
  resize,
  restore,
  restorePhoneSize,
  screenFor,
  tabBounds,
  titles,
  type Area,
  type Layout,
  type Panel,
  type PhoneFit,
  type Point,
} from "./layout";
import { resetEvent, surfaceFailed, surfacePainted } from "./bridge";
import "./surface.css";

const mac = isTauri() && /Mac/.test(navigator.platform);
const interactive = "button,input,textarea,select,a,.dd,[data-nodrag],[role=button]:not([data-grip])";

function pointer(e: PointerEvent, useScreen: boolean): Point {
  if (useScreen) return { x: e.screenX, y: e.screenY };
  // Some WebKit hosts zero both screen coordinates. Use the moving window
  // origin plus the local pointer, keeping the same basis until release.
  if (mac) return { x: window.screenX + e.clientX, y: window.screenY + e.clientY };
  return { x: e.clientX, y: e.clientY };
}

function area(m: Monitor): Area {
  const { position, size } = m.workArea;
  const a = { name: m.name, scale: m.scaleFactor, x: position.x, y: position.y, width: size.width, height: size.height };
  return mac ? inPoints(a) : a;
}
const native = () => (isTauri() ? getCurrentWindow() : null);
async function screens() {
  const browser = { name: "preview", x: 0, y: 0, width: innerWidth, height: innerHeight, scale: 1 };
  if (!native()) return { areas: [browser], fallback: browser };
  const [monitors, current] = await Promise.all([availableMonitors(), currentMonitor()]);
  const areas = monitors.map(area);
  return { areas, fallback: current ? area(current) : (areas[0] ?? browser) };
}

export type Tone = "ok" | "need" | "error";
export type SurfaceControls = {
  pinned: boolean;
  pin: () => void;
  docked: boolean;
  detach: () => void;
  fold: () => void;
};
type Props = {
  panel: Panel;
  tone: Tone;
  busy?: boolean;
  reveal?: number;
  status: string;
  children: (controls: SurfaceControls) => ReactNode;
  onError: (e: unknown) => void;
};

export function Surface({ panel, tone, busy = false, reveal, status, children, onError }: Props) {
  const [layout, setLayout] = useState<Layout>();
  const [folded, setFolded] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const last = useRef<Layout | undefined>(undefined);
  const content = useRef<HTMLDivElement>(null);
  const phoneFit = useRef<PhoneFit | undefined>(undefined);
  const active = useRef(false);
  const timer = useRef(0);
  const exit = useRef(0);
  const error = useRef(onError);
  error.current = onError;
  const blocked = useRef(busy);
  blocked.current = busy;
  const hasFocus = useRef(false);
  const gesture = useRef<{
    id: number;
    start: Layout;
    point: Point;
    useScreen: boolean;
    edge?: Edge;
    fromTab: boolean;
    moved: boolean;
    ending: boolean;
    origin: Point;
    areas: Promise<Area[]>;
    serial: number;
  } | null>(null);
  const appliedPin = useRef(true);
  const applied = useRef<Bounds | null>(null);
  const sequence = useRef(0);
  const suppressClick = useRef(false);
  const cancel = () => {
    clearTimeout(timer.current);
    clearTimeout(exit.current);
    setLeaving(false);
  };

  const place = useCallback(
    async (l: Layout, small: boolean, save = false) => {
      if (save && l.side) {
        const neighbors = (Object.keys(titles) as Panel[])
          .filter((p) => p !== panel)
          .map((p) => readLayout(localStorage.getItem(keyOf(p))))
          .filter((t): t is Layout => !!t);
        l = reserveTab(l, neighbors);
      }
      const stamp = ++sequence.current;
      const bounds = small ? tabBounds(l) : l;
      last.current = l;
      const win = native();
      if (save) localStorage.setItem(keyOf(panel), JSON.stringify(l));
      if (win) {
        const prev = applied.current;
        const changes = [];
        const sized = !prev || prev.width !== bounds.width || prev.height !== bounds.height;
        if (sized) {
          const Size = mac ? LogicalSize : PhysicalSize;
          changes.push(win.setSize(new Size(bounds.width, bounds.height)));
        }
        if (!prev || prev.x !== bounds.x || prev.y !== bounds.y || (mac && sized)) {
          const Position = mac ? LogicalPosition : PhysicalPosition;
          changes.push(win.setPosition(new Position(bounds.x, bounds.y)));
        }
        if (prev === null || l.pinned !== appliedPin.current) {
          changes.push(win.setAlwaysOnTop(l.pinned));
          appliedPin.current = l.pinned;
        }
        try {
          applied.current = bounds;
          await Promise.all(changes);
        } catch (err) {
          applied.current = null;
          throw err;
        }
      }
      if (active.current && stamp === sequence.current) {
        setLayout(l);
        setFolded(small);
      }
    },
    [panel],
  );

  const show = useCallback(() => {
    cancel();
    if (last.current) void place(last.current, false).catch(error.current);
  }, [place]);
  const hide = () => {
    cancel();
    const current = last.current;
    if (!current || !canFold(current, blocked.current, !!gesture.current || hasFocus.current)) return;
    setLeaving(true);
    exit.current = window.setTimeout(
      () => {
        if (canFold(current, blocked.current, !!gesture.current || hasFocus.current))
          void place(current, true).catch(error.current);
        setLeaving(false);
      },
      matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 155,
    );
  };
  const schedule = () => {
    if (!last.current?.side || folded || blocked.current || gesture.current || hasFocus.current) return;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(hide, leaveDelay);
  };

  useEffect(() => {
    let dead = false;
    active.current = true;
    const load = async (reset = false) => {
      const { areas, fallback } = await screens();
      if (dead) return;
      const saved = reset ? null : readLayout(localStorage.getItem(keyOf(panel)));
      const next = restore(panel, saved, areas, fallback, Number(localStorage.getItem("loop.pip.height")), phoneFit.current);
      if (reset) cancel();
      applied.current = null;
      await place(next, Boolean(saved?.side && !blocked.current && !reveal), true);
    };
    void load().catch((e) => {
      if (!dead) {
        if (native()) surfaceFailed(e);
        else error.current(e);
      }
    });
    const win = native();
    const listeners = win
      ? [
          win.listen(resetEvent, () => void load(true).catch(error.current)),
          win.onScaleChanged(() => {
            if (!gesture.current) void load().catch(error.current);
          }),
        ]
      : [];
    const refresh = () => {
      if (!gesture.current) void load().catch(error.current);
    };
    if (!win) window.addEventListener("resize", refresh);
    else document.body.classList.add("desktop-body");
    return () => {
      active.current = false;
      dead = true;
      clearTimeout(timer.current);
      clearTimeout(exit.current);
      window.removeEventListener("resize", refresh);
      document.body.classList.remove("desktop-body");
      listeners.forEach((p) => void p.then((off) => off()));
    };
  }, [panel, place, show]);
  const loaded = !!layout;
  useLayoutEffect(() => {
    if (panel !== "phone" || !loaded || folded || dragging) return;
    const phone = content.current?.querySelector<HTMLElement>(".pip");
    if (!phone) return;
    return observePhone(phone, ({ aspect, insetX, insetY }) => {
      const current = last.current;
      if (!current || gesture.current) return;
      const zoom = native() && !mac ? devicePixelRatio / current.area.scale : 1;
      const fit = { aspect, insetX: insetX * zoom, insetY: insetY * zoom };
      phoneFit.current = fit;
      const next = fitPhone(current, fit);
      if (Number.isFinite(next.height) && (next.height !== current.height || next.width !== current.width)) {
        void place(next, false, true).catch(error.current);
      }
    });
  }, [panel, loaded, folded, dragging, place]);
  useEffect(() => {
    if (loaded && native()) surfacePainted();
  }, [loaded]);
  useEffect(() => {
    if (busy || reveal) show();
  }, [busy, reveal, show]);
  useEffect(() => {
    if (!busy && !folded && layout?.side && !document.querySelector('[data-panel="' + panel + '"]:hover')) schedule();
  }, [busy, folded, layout?.side, reveal]);

  const begin = (e: PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (!layout || e.button !== 0 || !e.isPrimary) return;
    // A native WebKit drag may swallow pointerup. A new primary press always
    // starts a fresh gesture, even if the preceding one lost its release.
    if (gesture.current && !gesture.current.ending) {
      gesture.current = null;
      setDragging(false);
    }
    suppressClick.current = false;
    const grip = folded ? e.currentTarget : target.closest<HTMLElement>("[data-grip],[data-resize]");
    if (!grip || (!folded && target.closest(interactive))) return;
    const edge = grip.dataset.resize as Edge | undefined;
    if (mac) e.preventDefault();
    cancel();
    // WebKit screen coordinates move with the pointer even when the whole
    // webview moves underneath it. Tao's cursor_position uses the PRIMARY
    // monitor's pixel scale, which need not match the window's display.
    const useScreen = mac && (e.screenX !== 0 || e.screenY !== 0);
    const point = pointer(e, useScreen);
    const bounds = folded ? tabBounds(layout) : layout;
    const scale = mac ? 1 : devicePixelRatio;
    const origin = native()
      ? { x: bounds.x + e.clientX * scale, y: bounds.y + e.clientY * scale }
      : point;
    gesture.current = {
      id: e.pointerId,
      start: layout,
      edge,
      point,
      useScreen,
      fromTab: folded,
      moved: false,
      ending: false,
      origin,
      areas: screens().then((x) => x.areas),
      serial: 0,
    };
    grip.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent, done: boolean) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.id || g.ending) return;
    g.ending = done;
    const point = pointer(e, g.useScreen);
    if (!g.moved && Math.hypot(point.x - g.point.x, point.y - g.point.y) < 4) {
      if (done) {
        gesture.current = null;
        if (g.fromTab) show();
      }
      return;
    }
    g.moved = true;
    suppressClick.current = true;
    setDragging(true);
    const step = ++g.serial;
    const update = async () => {
      const origin = g.origin;
      const position = mac
        ? { x: origin.x + point.x - g.point.x, y: origin.y + point.y - g.point.y }
        : native() ? cursorPosition() : point;
      const [cursor, areas] = await Promise.all([position, g.areas]);
      if (!active.current || gesture.current !== g || g.serial !== step) return;
      const start = g.start;
      const grab = g.fromTab
        ? { x: start.width / 2, y: Math.min(start.height / 2, 32 * start.area.scale) }
        : { x: origin.x - start.x, y: origin.y - start.y };
      const next = g.edge
        ? resize(panel, start, g.edge, cursor.x - origin.x, cursor.y - origin.y, phoneFit.current)
        : movePanel(panel, start, grab, cursor, screenFor(cursor, areas, start.area), !g.fromTab, phoneFit.current);
      await place(next, false, done);
      if (done && gesture.current === g) {
        gesture.current = null;
        setDragging(false);
        if (next.side && !g.edge) hide();
        else if (next.side && !document.querySelector('[data-panel="' + panel + '"]:hover')) schedule();
      }
    };
    void update().catch((err) => {
      gesture.current = null;
      setDragging(false);
      error.current(err);
    });
    if (done)
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 0);
  };

  if (!layout) return null;
  const bounds = folded ? tabBounds(layout) : layout;
  const change = (patch: Partial<Layout>) => {
    cancel();
    void place({ ...layout, ...patch }, false, true).catch(error.current);
  };
  const controls = {
    pinned: layout.pinned,
    pin: () => change({ pinned: !layout.pinned }),
    docked: !!layout.side,
    detach: () => change({ side: null }),
    fold: hide,
  };
  return (
    <div
      data-panel={panel}
      data-side={layout.side || undefined}
      data-tone={tone}
      className={["desktop-surface", folded ? "folded" : "", leaving ? "leaving" : "", dragging ? "moving" : ""].join(
        " ",
      )}
      style={native() ? undefined : { left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
      onPointerDownCapture={begin}
      onDragStartCapture={(e) => {
        if (gesture.current) e.preventDefault();
      }}
      onPointerMove={(e) => move(e, false)}
      onPointerUp={(e) => move(e, true)}
      onLostPointerCapture={(e) => {
        const g = gesture.current;
        if (!g || g.id !== e.pointerId || g.ending) return;
        gesture.current = null;
        setDragging(false);
        suppressClick.current = false;
      }}
      onPointerCancel={() => {
        gesture.current = null;
        setDragging(false);
        suppressClick.current = false;
      }}
      onClickCapture={(e) => {
        if (suppressClick.current) {
          e.stopPropagation();
          e.preventDefault();
        }
      }}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement;
        if (panel !== "phone" || folded || !target.closest(".hd") || target.closest(interactive)) return;
        change(restorePhoneSize(layout, phoneFit.current));
      }}
      onPointerEnter={() => {
        cancel();
        if (folded && !gesture.current) timer.current = window.setTimeout(show, hoverDelay);
      }}
      onPointerLeave={() => {
        clearTimeout(timer.current);
        schedule();
      }}
      onFocusCapture={(e) => {
        if ((e.target as HTMLElement).matches("input,textarea,select,[contenteditable]")) {
          hasFocus.current = true;
          cancel();
        }
      }}
      onBlurCapture={() => {
        hasFocus.current = false;
        if (!document.querySelector('[data-panel="' + panel + '"]:hover')) schedule();
      }}
    >
      <div ref={content} className="surface-content" inert={folded}>
        {children(controls)}
        {edges.map((edge) => (
          <span
            aria-hidden="true"
            className={panel === "phone" ? "pip-resize " + edge : undefined}
            key={edge}
            data-resize={edge}
          />
        ))}
      </div>
      {folded && (
        <button
          className="surface-tab"
          aria-label={"展开" + titles[panel]}
          title={titles[panel] + " · " + status + " · 拖出取消吸附"}
          onClick={show}
        >
          <i />
        </button>
      )}
    </div>
  );
}
