import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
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
import {
  canFold,
  hoverDelay,
  keyOf,
  leaveDelay,
  movePanel,
  readLayout,
  reserveTab,
  resize,
  restore,
  screenFor,
  tabBounds,
  titles,
  type Area,
  type Layout,
  type Panel,
  type Point,
} from "./layout";
import { resetEvent, surfaceFailed, surfacePainted } from "./bridge";
import "./surface.css";

function area(m: Monitor): Area {
  const { position, size } = m.workArea;
  return { name: m.name, scale: m.scaleFactor, x: position.x, y: position.y, width: size.width, height: size.height };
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
    edge?: Edge;
    fromTab: boolean;
    moved: boolean;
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
        if (!prev || prev.width !== bounds.width || prev.height !== bounds.height)
          changes.push(win.setSize(new PhysicalSize(bounds.width, bounds.height)));
        if (!prev || prev.x !== bounds.x || prev.y !== bounds.y)
          changes.push(win.setPosition(new PhysicalPosition(bounds.x, bounds.y)));
        if (prev === null || l.pinned !== appliedPin.current) {
          changes.push(win.setAlwaysOnTop(l.pinned));
          appliedPin.current = l.pinned;
        }
        applied.current = bounds;
        await Promise.all(changes);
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
      const next = restore(panel, saved, areas, fallback, Number(localStorage.getItem("loop.pip.height")));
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
  useEffect(() => {
    if (loaded && native()) surfacePainted();
  }, [loaded]);
  useEffect(() => {
    if (busy || reveal) show();
  }, [busy, reveal, show]);
  useEffect(() => {
    if (!busy && !folded && layout?.side && !document.querySelector('[data-panel="' + panel + '"]:hover')) schedule();
  }, [busy, folded, layout?.side, reveal]);

  const begin = (e: PointerEvent) => {
    const target = e.target as HTMLElement;
    if (!layout || e.button !== 0 || !e.isPrimary || gesture.current) return;
    suppressClick.current = false;
    const edge = target.closest<HTMLElement>("[data-resize]")?.dataset.resize as Edge | undefined;
    if (
      !edge &&
      !folded &&
      (!target.closest("[data-grip]") || target.closest("button,input,textarea,select,a,.dd,[data-nodrag]"))
    )
      return;
    cancel();
    const point = { x: e.clientX, y: e.clientY };
    const bounds = folded ? tabBounds(layout) : layout;
    const origin = native()
      ? { x: bounds.x + point.x * devicePixelRatio, y: bounds.y + point.y * devicePixelRatio }
      : point;
    gesture.current = {
      id: e.pointerId,
      start: layout,
      edge,
      point,
      fromTab: folded,
      moved: false,
      origin,
      areas: screens().then((x) => x.areas),
      serial: 0,
    };
    (folded ? e.currentTarget : target).setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent, done: boolean) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.id) return;
    const point = { x: e.clientX, y: e.clientY };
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
      const [cursor, areas] = await Promise.all([native() ? cursorPosition() : point, g.areas]);
      if (!active.current || gesture.current !== g || g.serial !== step) return;
      const start = g.start;
      const grab = g.fromTab
        ? { x: start.width / 2, y: Math.min(start.height / 2, 32 * start.area.scale) }
        : { x: origin.x - start.x, y: origin.y - start.y };
      const next = g.edge
        ? resize(panel, start, g.edge, cursor.x - origin.x, cursor.y - origin.y)
        : movePanel(panel, start, grab, cursor, screenFor(cursor, areas, start.area), !g.fromTab);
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
      onPointerMove={(e) => move(e, false)}
      onPointerUp={(e) => move(e, true)}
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
      <div className="surface-content" inert={folded}>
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
