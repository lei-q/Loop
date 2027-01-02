import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as Pointer } from "react";
import type { CanvasKind, CanvasRequest, SpaceProps } from "../sdk";
import {
  addDerived,
  bounds,
  clamp,
  createSnapshot,
  edit,
  fit,
  generate,
  getModels,
  history,
  importMedia,
  load,
  persist,
  place,
  primeModels,
  run,
  setView,
  types,
  useBoard,
  type Bridge,
  type Card,
  type Point,
  type View,
} from "./board";
import { download, Empty, Icon, Media, Preview, Tool } from "./Media";
import { Composer } from "./Composer";
import { AnnotateTool, AudioTool, CompareTool, ConsistencyTool, CropTool, VariationsTool, VideoTool } from "./Tools";
import { Projects } from "./Projects";
import "./style.css";

export default function Aigc({ aigc, toast, tab }: SpaceProps) {
  const [state, set] = useState("loading");
  useEffect(() => {
    if (!aigc || state !== "loading") return;
    let dead = false;
    load(aigc)
      .then(() => {
        if (!dead) set("ready");
      })
      .catch(() => {
        if (!dead) set("error");
      });
    return () => {
      dead = true;
    };
  }, [state]);
  if (!aigc) return <p className="page">请更新 LOOP 桌面端后打开画布。</p>;
  if (state === "error")
    return (
      <p className="page">
        本机画布暂时无法读取。
        <button className="btn" onClick={() => set("loading")}>
          重新读取
        </button>
      </p>
    );
  return state === "ready" ? (
    <Workspace bridge={aigc} toast={toast} tab={tab} />
  ) : (
    <p className="page">正在打开画布…</p>
  );
}

type Gesture = {
  mode: "pan" | "move" | "box";
  start: Point;
  offset: Point;
  camera: View;
  ids: string[];
  pointer: number;
};
const zero = { x: 0, y: 0 };
const editable = (target: EventTarget | null) =>
  target instanceof Element &&
  !!target.closest("textarea,input,select,[contenteditable=true],dialog,.sheet2,.fx-panel");
const pending = (c: Card) => !c.ready && !c.error;
const sameGroup = (a: Card, b: Card) => a.id === b.id || (!!a.group && a.group === b.group);
function box(g: Gesture) {
  const { start, offset } = g;
  return {
    x: start.x + Math.min(0, offset.x),
    y: start.y + Math.min(0, offset.y),
    w: Math.abs(offset.x),
    h: Math.abs(offset.y),
  };
}

function agentKind(text: string): CanvasKind | undefined {
  const value = text.toLowerCase();
  if (!/(生成|制作|创建|做|绘制|画|设计|出一|来一|create|make|generate|design)/i.test(value)) return;
  if (/(视频|动画|短片|镜头|video|animation|clip)/i.test(value)) return "video";
  if (/(配音|音效|声音|朗读|voice|audio|sound)/i.test(value)) return "audio";
  if (/(图片|图像|海报|封面|插画|照片|image|poster|illustration|photo)/i.test(value)) return "image";
}

function Workspace({ bridge, toast, tab }: { bridge: Bridge; toast: SpaceProps["toast"]; tab?: string }) {
  const { items, view, writes, issue, undo, redo, projectName } = useBoard();
  const root = useRef<HTMLDivElement>(null);
  const [size, resize] = useState(zero);
  const [ids, select] = useState<string[]>([]);
  const [hand, pan] = useState(false);
  const [space, hold] = useState(false);
  const [drag, move] = useState<Gesture>();
  const [panel, open] = useState("");
  const [initial, reuse] = useState<CanvasRequest>();
  const [composeTarget, targetCompose] = useState<{ screen: Point; world: Point }>();
  const [linkedIds, link] = useState<string[]>([]);
  const [agentMode, setAgentMode] = useState(false);
  const [agentStatus, setAgentStatus] = useState("");
  const [agentTaskId, setAgentTaskId] = useState("");
  const [hover, drop] = useState(false);
  const [busy, work] = useState(0);
  const [preview, show] = useState("");
  const camera =
    drag?.mode === "pan"
      ? {
          ...drag.camera,
          x: drag.camera.x - drag.offset.x / drag.camera.k,
          y: drag.camera.y - drag.offset.y / drag.camera.k,
        }
      : view;
  const { x, y, k } = camera;
  const visible =
    drag?.mode === "move"
      ? items.map((c) =>
          drag.ids.includes(c.id) ? { ...c, x: c.x + drag.offset.x / k, y: c.y + drag.offset.y / k } : c,
        )
      : items;
  const selected = items.filter((c) => ids.includes(c.id));
  const single = selected.length === 1 ? selected[0] : undefined;
  const active = items.find((c) => c.id === preview);
  const refs = linkedIds.flatMap((id) => items.filter((c) => c.id === id && c.ready));
  const group = selected.length > 1 && selected.every((c) => !!c.group && c.group === selected[0].group);
  const generating = items.filter(pending);
  const errors = items.filter((c) => c.error);
  const agentTask = agentTaskId ? items.find((card) => card.id === agentTaskId) : undefined;
  const at = (p: Point, v = camera) => ({ x: v.x + (p.x - size.x / 2) / v.k, y: v.y + (p.y - size.y / 2) / v.k });
  function point(clientX: number, clientY: number) {
    const r = root.current!.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  }
  function focus(cards: Card[] = items) {
    setView(fit(cards, size.x, size.y));
  }
  function scale(next: number, p = { x: size.x / 2, y: size.y / 2 }) {
    const fixed = at(p);
    const k = clamp(next);
    const v = { k, x: fixed.x - (p.x - size.x / 2) / k, y: fixed.y - (p.y - size.y / 2) / k };
    setView(v, true);
  }
  function close() {
    open("");
    show("");
    reuse(undefined);
    targetCompose(undefined);
    link([]);
  }
  function openTool(name: string) {
    open(name);
    show("");
  }
  async function makeDerived(blob: Blob, name: string, kind: "image" | "video" | "audio" = "image") {
    const id = await addDerived(blob, name, kind, single ? { x: single.x + single.w + 110, y: single.y } : camera, single ? [single] : []);
    select([id]);
    return id;
  }
  function compose(request?: CanvasRequest, card?: Card, target?: { screen: Point; world: Point }) {
    let next: string[] = [];
    if (card) {
      const available = card.refs.filter((id) => items.some((c) => c.id === id));
      if (available.length < card.refs.length) toast("部分参考图已移除，请重新选择", true);
      select(available);
      next = available;
    } else if (!target) {
      next = selected.filter((item) => item.ready).map((item) => item.id);
    } else {
      select([]);
    }
    link(next);
    reuse(request);
    targetCompose(target || { screen: { x: size.x / 2, y: size.y / 2 }, world: camera });
    open("compose");
    show("");
  }
  function save(card: Card) {
    void download(card).catch(() => toast("原文件读取失败", true));
  }
  function connect(cards: Card[]) {
    const ready = cards.filter((card) => card.ready).map((card) => card.id);
    if (!ready.length) return;
    link((ids) => [...new Set([...ids, ...ready])]);
    select(ready);
  }
  async function add(files: Promise<File>[], origin?: Point) {
    if (!files.length) return;
    work((n) => n + files.length);
    close();
    try {
      const result = await importMedia(files, origin ? at(origin) : camera, size);
      if (result.ids.length) select(result.ids);
      if (result.failed) toast(result.failed + " 个文件无法读取，请核对格式和原文件", true);
    } catch (e) {
      toast(String(e), true);
    } finally {
      work((n) => n - files.length);
    }
  }
  function apply(change: (card: Card, i: number) => Card) {
    edit(items.map((c) => (ids.includes(c.id) ? change(c, selected.indexOf(c)) : c)));
  }
  function arrange() {
    const b = bounds(selected);
    const arranged = place(
      selected,
      { x: b.x + b.w / 2, y: b.y + b.h / 2 },
      [],
      items.filter((c) => !ids.includes(c.id)),
    );
    apply((_, i) => arranged[i]);
    focus(arranged);
  }
  function remove() {
    if (!selected.length) return;
    if (selected.some(pending)) return toast("生成中的任务需等结果返回后再移除", true);
    open("delete");
  }
  function back(redo: boolean) {
    close();
    select([]);
    history(redo);
  }
  function start(e: Pointer<HTMLDivElement>) {
    if (e.button > 1 || !e.isPrimary || drag) return;
    const target = e.target as Element;
    const card = items.find((c) => c.id === target.closest<HTMLElement>("[data-card]")?.dataset.card);
    if (target.closest("button,select,input,textarea")) return;
    if (target.closest("audio,video") && !space && !hand && e.button !== 1 && panel !== "compose") {
      if (card && !ids.includes(card.id)) select(items.filter((c) => sameGroup(c, card)).map((c) => c.id));
      return;
    }
    if (panel && panel !== "compose") close();
    const moving = hand || space || e.button === 1;
    let next = ids;
    const multi = e.shiftKey || e.ctrlKey || e.metaKey;
    if (!moving && card) {
      const members = items.filter((c) => sameGroup(c, card)).map((c) => c.id);
      if (multi)
        next = ids.includes(card.id)
          ? ids.filter((id) => !members.includes(id))
          : [...new Set([...ids, ...members])];
      else if (!ids.includes(card.id)) next = members;
      select(next);
      if (!next.includes(card.id)) return;
    } else if (!moving && !multi) {
      next = [];
      select([]);
    }
    (target.closest("[data-card]") || e.currentTarget).setPointerCapture(e.pointerId);
    move({
      mode: moving ? "pan" : card ? "move" : "box",
      start: point(e.clientX, e.clientY),
      offset: zero,
      camera,
      ids: next,
      pointer: e.pointerId,
    });
  }
  function finish(e: Pointer<HTMLDivElement>) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const g = {
      ...drag,
      offset: { x: point(e.clientX, e.clientY).x - drag.start.x, y: point(e.clientX, e.clientY).y - drag.start.y },
    };
    move(undefined);
    const composer = root.current?.querySelector<HTMLElement>(".ag-compose");
    const composerBox = composer?.getBoundingClientRect();
    if (
      g.mode === "move" &&
      panel === "compose" &&
      composerBox &&
      e.clientX >= composerBox.left &&
      e.clientX <= composerBox.right &&
      e.clientY >= composerBox.top &&
      e.clientY <= composerBox.bottom
    ) {
      connect(items.filter((card) => g.ids.includes(card.id)));
      return;
    }
    const { x: dx, y: dy } = g.offset;
    if (Math.hypot(dx, dy) < 3) return;
    if (g.mode === "pan") setView({ k, x: g.camera.x - dx / k, y: g.camera.y - dy / k });
    if (g.mode === "move")
      edit(items.map((c) => (g.ids.includes(c.id) ? { ...c, x: c.x + dx / k, y: c.y + dy / k } : c)));
    if (g.mode === "box") {
      const b = box(g),
        a = at(b);
      const hits = items.filter(
        (c) => c.x + c.w >= a.x && c.x <= a.x + b.w / k && c.y + c.h >= a.y && c.y <= a.y + b.h / k,
      );
      select([...new Set([...g.ids, ...items.filter((c) => hits.some((h) => sameGroup(c, h))).map((c) => c.id)])]);
    }
  }

  useLayoutEffect(() => {
    const el = root.current!;
    const observer = new ResizeObserver(() => resize({ x: el.clientWidth, y: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    primeModels(bridge);
  }, [bridge]);
  useEffect(() => {
    const onDrawer = (event: Event) => {
      const detail = (event as CustomEvent<{ open?: boolean; page?: string; spaceId?: string }>).detail;
      const active = !!detail?.open && detail.page === "space" && detail.spaceId === "aigc";
      setAgentMode(active);
      if (!active) {
        setAgentStatus("");
        setAgentTaskId("");
      } else {
        setAgentStatus("等待你的制作指令");
      }
    };
    window.addEventListener("loop-chat-drawer", onDrawer);
    return () => window.removeEventListener("loop-chat-drawer", onDrawer);
  }, []);
  useEffect(() => {
    if (!agentTaskId || !agentTask) return;
    if (agentTask.error) setAgentStatus("生成失败，请回到对话修改要求");
    else if (agentTask.ready) setAgentStatus("生成完成，结果已放回画布");
    else setAgentStatus("正在生成，结果会自动回到画布");
  }, [agentTaskId, agentTask?.error, agentTask?.ready]);
  useEffect(() => {
    if (!agentMode) return;
    const receive = async (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; files?: string[] }>).detail;
      const text = detail?.text?.trim() || "";
      const kind = agentKind(text);
      if (!kind) return;
      setAgentStatus("正在理解指令并选择" + (kind === "video" ? "视频" : kind === "audio" ? "音频" : "图片") + "模型…");
      try {
        const models = await getModels(bridge);
        const model = models.find((item) => item.kind === kind);
        if (!model) throw Error("当前没有可用的" + (kind === "video" ? "视频" : kind === "audio" ? "音频" : "图片") + "模型");
        const tiers = Object.keys(model.rates);
        const request: CanvasRequest = {
          kind,
          prompt: text,
          model: model.id,
          ratio: kind === "video" ? "16:9" : "1:1",
          seconds: 5,
          resolution: tiers[0] || "720p",
          voice: "alloy",
        };
        const refs = selected.filter((card) => card.ready);
        const id = generate(
          bridge,
          request,
          refs,
          { x: size.x || 960, y: size.y || 640 },
          { x: camera.x, y: camera.y },
        );
        select([id]);
        setAgentTaskId(id);
        setAgentStatus("正在生成，结果会自动回到画布");
        if (detail?.files?.length) toast("已收到对话附件，当前 Agent 先按文字调用模型", false);
      } catch (error) {
        setAgentStatus("无法启动生成，请在对话中调整要求");
        toast(String(error), true);
      }
    };
    window.addEventListener("loop-aigc-agent-message", receive);
    return () => window.removeEventListener("loop-aigc-agent-message", receive);
  }, [agentMode, bridge, camera.x, camera.y, selected, size.x, size.y, toast]);
  useEffect(() => {
    if (tab === "generate") compose();
  }, [tab]);
  useEffect(() => {
    const el = root.current!;
    const wheel = (e: WheelEvent) => {
      if (!(e.target as Element).closest(".ag-stage")) return;
      e.preventDefault();
      if (!drag)
        scale(
          k * Math.exp(-Math.sign(e.deltaY) * Math.min(0.3, Math.abs(e.deltaY) * 0.002)),
          point(e.clientX, e.clientY),
        );
    };
    const paste = (e: ClipboardEvent) => {
      if (
        !document.hasFocus() ||
        active ||
        editable(e.target) ||
        document.querySelector("dialog[open],.sheet2,.fx-panel")
      )
        return;
      const files = Array.from(e.clipboardData?.files || []);
      if (files.length) {
        e.preventDefault();
        void add(files.map((f) => Promise.resolve(f)));
      }
    };
    const down = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open],.sheet2,.fx-panel") || e.isComposing || e.defaultPrevented) return;
      if (editable(e.target) && !root.current?.contains(e.target as Node)) return;
      if (e.key === "Escape") {
        if (!active && !panel && !drag && !ids.length) return;
        e.preventDefault();
        if (active || panel) close();
        else if (drag) move(undefined);
        else select([]);
        return;
      }
      if (editable(e.target) || active || (panel && panel !== "compose")) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (e.code === "Space" && !(e.target as Element).closest("video,audio,button")) hold(true);
      else if (mod && key === "a") select(items.map((c) => c.id));
      else if (mod && (key === "z" || key === "y")) back(key === "y" || e.shiftKey);
      else if (mod && key === "g" && selected.length > 1) toggleGroup();
      else if (key === "delete" || key === "backspace") remove();
      else if (!mod && key === "f") focus(selected.length ? selected : items);
      else if (!mod && key === "h") pan(true);
      else if (!mod && key === "v") pan(false);
      else return;
      e.preventDefault();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") hold(false);
    };
    const reset = () => {
      hold(false);
      move(undefined);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    document.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", reset);
    window.addEventListener("paste", paste);
    const off = bridge.drops((files, x, y) => void add(files, point(x, y)));
    return () => {
      el.removeEventListener("wheel", wheel);
      document.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", reset);
      window.removeEventListener("paste", paste);
      off();
    };
  });
  function toggleGroup() {
    const tag = group ? undefined : crypto.randomUUID();
    apply((c) => ({ ...c, group: tag }));
  }
  const region = drag?.mode === "box" && box(drag);
  const linked = new Map(visible.map((c) => [c.id, c]));
  const loaded = visible.filter(
    (c) =>
      (Math.abs(c.x + c.w / 2 - x) - c.w / 2) * k < size.x / 2 + 300 &&
      (Math.abs(c.y + c.h / 2 - y) - c.h / 2) * k < size.y / 2 + 300,
  );
  let gap = 24 * k;
  while (gap < 14) gap *= 2;
  while (gap > 32) gap /= 2;
  const composeHalf = Math.min(270, Math.max(120, (size.x - 32) / 2));
  return (
    <div
      ref={root}
      className="ag-root"
      data-aigc-drop=""
      data-generating={panel === "compose" && generating.length ? "true" : undefined}
      aria-label="AIGC 无限画布"
      data-agent={agentMode ? "true" : undefined}
      onDragOver={(e) => {
        e.preventDefault();
        drop(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) drop(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        drop(false);
        void add(
          Array.from(e.dataTransfer.files).map((f) => Promise.resolve(f)),
          point(e.clientX, e.clientY),
        );
      }}
    >
      <div
        className={"ag-stage" + (hand || space ? " ag-pan" : "") + (drag ? " ag-moving" : "")}
        style={{
          backgroundSize: gap + "px " + gap + "px",
          backgroundPosition: size.x / 2 - x * k + "px " + (size.y / 2 - y * k) + "px",
        }}
        onPointerDown={start}
        onDoubleClick={(e) => {
          if (hand || space || (e.target as Element).closest("[data-card]")) return;
          e.preventDefault();
          const screen = point(e.clientX, e.clientY);
          compose(undefined, undefined, { screen, world: at(screen) });
        }}
        onPointerCancel={() => move(undefined)}
        onPointerUp={finish}
        onPointerMove={(e) => {
          if (!drag || drag.pointer !== e.pointerId) return;
          const p = point(e.clientX, e.clientY);
          move({ ...drag, offset: { x: p.x - drag.start.x, y: p.y - drag.start.y } });
        }}
      >
        <div
          className="ag-world"
          style={{
            transform: "translate(" + (size.x / 2 - x * k) + "px," + (size.y / 2 - y * k) + "px) scale(" + k + ")",
          }}
        >
          <svg className="ag-lines" width="1" height="1" aria-hidden>
            {visible.flatMap((c) =>
              c.refs.map((id) => {
                const src = linked.get(id);
                if (!src) return null;
                const a = src.x + src.w,
                  b = src.y + src.h / 2,
                  d = c.y + c.h / 2,
                  m = Math.max(54, Math.abs(c.x - a) * 0.46);
                return (
                  <path
                    key={id + c.id}
                    d={`M${a} ${b} C${a + m} ${b} ${c.x - m} ${d} ${c.x} ${d}`}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              }),
            )}
            {panel === "compose" && composeTarget &&
              refs.map((c) => {
                const a = c.x + c.w,
                  b = c.y + c.h / 2,
                  d = composeTarget.world.y,
                  m = Math.max(54, Math.abs(composeTarget.world.x - a) * 0.46);
                return (
                  <path
                    key={"compose-" + c.id}
                    className="ag-compose-link"
                    d={`M${a} ${b} C${a + m} ${b} ${composeTarget.world.x - m} ${d} ${composeTarget.world.x} ${d}`}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              })}
          </svg>
          {loaded.map((c) => (
            <article
              key={c.id}
              className="ag-card"
              data-card={c.id}
              data-kind={c.kind}
              data-selected={ids.includes(c.id)}
              data-group={c.group}
              style={{ width: c.w, height: c.h, transform: `translate(${c.x}px,${c.y}px)` }}
              onDoubleClick={() => {
                if (c.ready) show(c.id);
              }}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.target === e.currentTarget) {
                  select([c.id]);
                  if (c.ready) show(c.id);
                }
              }}
            >
              <div className="ag-label">
                <Icon name={c.kind} size={15} />
                <span title={c.name}>{c.name}</span>
                {c.group && <Icon name="group" size={14} />}
                {c.request && <Icon name="spark" size={14} />}
              </div>
              {c.ready ? (
                <Media card={c} />
              ) : c.error ? (
                <div className="ag-state">
                  <span className="ag-error">{c.error}</span>
                  {c.job && <button onClick={() => void run(bridge, c)}>查询原任务</button>}
                  <button onClick={() => compose(c.request, c)}>修改参数</button>
                </div>
              ) : (
                <div className="ag-state">
                  <span className="ag-spin" />
                  正在生成{types[c.kind]}…
                </div>
              )}
            </article>
          ))}
        </div>
        {region && (
          <div
            className="ag-region"
            style={{ left: region.x, top: region.y, width: region.w, height: region.h }}
          />
        )}
        {panel === "compose" && composeTarget && (
          <div
            className="ag-compose-anchor"
            style={{ left: composeTarget.screen.x, top: composeTarget.screen.y }}
            aria-hidden
          >
            <span>生成</span>
          </div>
        )}
      </div>

      <header className="ag-heading">
        <h2>AIGC</h2><button className="ag-project-chip" onClick={() => open(panel === "projects" ? "" : "projects")}>{projectName}⌄</button>
        {agentMode && <span className="ag-agent-pill"><Icon name="spark" size={14} /> Loop Agent</span>}
        {agentMode && <small className="ag-agent-status" role="status">{agentStatus}</small>}
        <span>{items.length ? items.length + " 个素材" : "无限画布"}</span>
        {issue ? (
          <button className="ag-error" onClick={persist}>
            {issue} · 重试
          </button>
        ) : (
          <small role="status">
            {busy ? (
              "正在导入 " + busy + " 项"
            ) : writes ? (
              "保存中…"
            ) : (
              <>
                <Icon name="check" size={14} />
                已存本机
              </>
            )}
          </small>
        )}
        {generating.length > 0 && <button onClick={() => focus(generating)}>{generating.length} 个生成中</button>}
        {errors.length > 0 && (
          <button className="ag-error" onClick={() => focus(errors)}>
            {errors.length} 个未完成
          </button>
        )}
      </header>
      <div className="ag-history ag-panel">
        <Tool name="undo" label="撤销 (Ctrl Z)" disabled={!undo} click={() => back(false)} />
        <Tool name="redo" label="重做 (Ctrl Shift Z)" disabled={!redo} click={() => back(true)} />
        <Tool
          name="help"
          label="操作提示"
          active={panel === "help"}
          click={() => open(panel === "help" ? "" : "help")}
        />
      </div>
      <div className="ag-tools ag-panel">
        <Tool name="pointer" label="选择与框选 (V)" active={!hand && !space} click={() => pan(false)} />
        <Tool name="hand" label="平移画布 (H)" active={hand || space} click={() => pan(true)} />
      </div>
      <div className="ag-zoom ag-panel">
        <Tool name="minus" label="缩小" click={() => scale(k / 1.25)} />
        <button className="ag-percent" title="还原到 100%" onClick={() => scale(1)}>
          {k < 0.01 ? (k * 100).toFixed(1) : Math.round(k * 100)}%
        </button>
        <Tool name="plus" label="放大" click={() => scale(k * 1.25)} />
        <Tool name="fit" label="显示全部素材" click={() => focus()} />
      </div>

      {!items.length && !busy && !panel && <Empty />}
      {panel === "help" && (
        <div className="ag-help ag-panel">
          <header>
            <strong>操作提示</strong>
            <Tool name="close" label="关闭提示" click={close} />
          </header>
          {[
            ["缩放", "滚轮"],
            ["平移", "按住空格拖动 / 中键"],
            ["多选", "框选 / Shift 点选"],
            ["连入生成", "选中素材后点参考生成"],
            ["编组参考", "Ctrl G 后整组占一个槽"],
            ["查看原图与参数", "双击素材"],
            ["聚焦选中或全部", "F"],
            ["组合 / 解组", "Ctrl G"],
            ["移除", "Delete"],
            ["返回", "Esc"],
          ].map(([a, b]) => (
            <div key={a}>
              {a}
              <span>{b}</span>
            </div>
          ))}
        </div>
      )}
      {panel === "projects" && <Projects close={close} />}
      {panel === "crop" && single?.kind === "image" && <CropTool card={single} close={close} make={makeDerived} />}
      {panel === "annotate" && single?.kind === "image" && <AnnotateTool card={single} close={close} make={makeDerived}
        after={id => { select([single.id, id]); open("compose"); }} />}
      {panel === "compare" && selected.length > 1 && <CompareTool cards={selected.filter(c => c.ready)} close={close} />}
      {panel === "check" && selected.length > 1 && <ConsistencyTool cards={selected} close={close} />}
      {panel === "variations" && single?.kind === "image" && <VariationsTool bridge={bridge} card={single} close={close}
        viewport={size} created={id => select([id])} />}
      {panel === "video-tools" && single?.kind === "video" && <VideoTool card={single} close={close} make={makeDerived} />}
      {panel === "audio-tools" && single?.kind === "audio" && <AudioTool card={single} close={close} make={makeDerived} />}
      {panel === "delete" && (
        <div className="ag-shade" onClick={close}>
          <section className="ag-confirm ag-panel" role="alertdialog" onClick={(e) => e.stopPropagation()}>
            <h3>移除选中的 {selected.length} 项？</h3>
            <p>不会删除原文件。关闭 LOOP 前可撤销。</p>
            <footer>
              <button autoFocus onClick={close}>
                取消
              </button>
              <button
                className="ag-error"
                onClick={() => {
                  createSnapshot("移除前");
                  edit(items.filter((c) => !ids.includes(c.id)));
                  select([]);
                  close();
                }}
              >
                确认移除
              </button>
            </footer>
          </section>
        </div>
      )}
      {active && (
        <Preview
          key={active.id}
          card={active}
          close={close}
          save={() => save(active)}
          reuse={() => compose(active.request, active)}
        />
      )}
      <div
        className="ag-bottom"
        style={
          composeTarget
            ? {
                left: `${Math.max(composeHalf, Math.min(size.x - composeHalf, composeTarget.screen.x))}px`,
                top: `${composeTarget.screen.y < 300 ? composeTarget.screen.y + 20 : composeTarget.screen.y - 20}px`,
                bottom: "auto",
                transform: composeTarget.screen.y < 300 ? "translateX(-50%)" : "translate(-50%, -100%)",
              }
            : undefined
        }
      >
        {panel === "compose" ? (
          <Composer
            bridge={bridge}
            refs={refs}
            viewport={size}
            initial={initial}
            origin={composeTarget?.world}
            close={close}
            remove={(id) => link((current) => current.filter((item) => item !== id))}
            created={(id) => {
              select([id]);
            }}
          />
        ) : (
          <div className="ag-actions ag-panel">
            {selected.length > 0 && (
              <>
                <button className="ag-count" onClick={() => select([])} title="取消选择">
                  {selected.length} 项<Icon name="close" size={14} />
                </button>
                {single?.ready && (
                  <>
                    <Tool name="expand" label="查看素材" click={() => show(single.id)} />
                    <Tool name="download" label="下载原文件" click={() => save(single)} />
                    {single.kind === "image" && <>
                      <Tool name="crop" label="裁切 / 平台尺寸" click={() => openTool("crop")} />
                      <Tool name="paint" label="批注改图" click={() => openTool("annotate")} />
                      {single.request && <Tool name="branch" label="组图 / 批量发散" click={() => openTool("variations")} />}
                    </>}
                    {single.kind === "video" && <Tool name="video" label="视频工具" click={() => openTool("video-tools")} />}
                    {single.kind === "audio" && <Tool name="audio" label="音频工具" click={() => openTool("audio-tools")} />}
                  </>
                )}
                {selected.length > 1 && (
                  <>
                    <Tool name="grid" label="整齐排列" click={arrange} />
                    <Tool name="group" label={group ? "解组" : "组合"} active={group} click={toggleGroup} />
                    <Tool name="compare" label="并排对比" click={() => openTool("compare")} />
                    <Tool name="check" label="一致性检查" click={() => openTool("check")} />
                  </>
                )}
                <Tool name="delete" label="移除选中素材" disabled={selected.some(pending)} click={remove} />
              </>
            )}
            {selected.some((item) => item.ready) && (
              <button className="ag-primary" onClick={() => compose()}>
                <Icon name="spark" />
                参考生成
              </button>
            )}
          </div>
        )}
      </div>
      {hover && <div className="ag-drop">松开放入画布</div>}
    </div>
  );
}
