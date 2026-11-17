import { useState } from "react";
import { api, Action, Observation, ObserveMode, UiNode } from "../lib/api";

/**
 * Developer page for W0: look at a phone the way Loop will (screenshot + UI tree + timings),
 * click a node or the screenshot to tap through `act`, and see what each step costs.
 */
export function ObservePanel({ serial, onClose }: { serial: string; onClose: () => void }) {
  const [obs, setObs] = useState<Observation | null>(null);
  const [mode, setMode] = useState<ObserveMode>("both");
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [hover, setHover] = useState<UiNode | null>(null);
  const [text, setText] = useState("");
  const [pkg, setPkg] = useState("com.xingin.xhs");
  const [view, setView] = useState<"lines" | "nodes">("lines");
  // Real screen size from the screenshot. The dump's root node can be a dialog, not the screen.
  const [shotSize, setShotSize] = useState<{ w: number; h: number } | null>(null);

  const note = (m: string) => setLog((l) => [`${new Date().toLocaleTimeString()} ${m}`, ...l].slice(0, 50));

  const observe = async () => {
    setBusy(true);
    try {
      const o = await api.observe(serial, mode);
      setObs(o);
      const t = o.timings;
      note(`observe ${mode}: ${t.totalMs}ms (screencap ${t.screencapMs ?? "-"} / dump ${t.dumpMs ?? "-"})` +
        (o.treeError ? ` · dump 失败：${o.treeError}` : ""));
    } catch (e) {
      note(`observe 失败：${e}`);
    } finally {
      setBusy(false);
    }
  };

  const act = async (a: Action, reobserve = true) => {
    try {
      const r = await api.act(serial, a);
      note(`${a.type} ${JSON.stringify(a).slice(0, 80)} → ${r.ms}ms${r.via ? ` (${r.via})` : ""}`);
      if (reobserve) setTimeout(observe, 600);
    } catch (e) {
      note(`${a.type} 失败：${e}`);
    }
  };

  const screen = shotSize;
  const clickShot = (e: React.MouseEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const r = img.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * img.naturalWidth);
    const y = Math.round(((e.clientY - r.top) / r.height) * img.naturalHeight);
    act({ type: "tap", x, y });
  };
  const tapNode = (n: UiNode) =>
    act({ type: "tap", x: Math.round((n.bounds.left + n.bounds.right) / 2), y: Math.round((n.bounds.top + n.bounds.bottom) / 2) });

  const nodes = (obs?.tree?.nodes ?? []).filter(
    (n) => n.bounds.right > n.bounds.left && (n.text || n.desc || n.clickable || n.id),
  );

  return (
    <div className="observe">
      <div className="observe-bar">
        <b>Observe · {serial}</b>
        <select value={mode} onChange={(e) => setMode(e.target.value as ObserveMode)}>
          <option value="both">截图 + UI 树</option>
          <option value="tree">只要 UI 树</option>
          <option value="screen">只要截图</option>
        </select>
        <button className="primary" disabled={busy} onClick={observe}>{busy ? "观察中…" : "Observe"}</button>
        <button onClick={() => act({ type: "back" })}>返回</button>
        <button onClick={() => act({ type: "home" })}>主页</button>
        <button onClick={() => act({ type: "swipe", x1: 540, y1: 1600, x2: 540, y2: 700, ms: 350 })}>上滑</button>
        <input value={pkg} onChange={(e) => setPkg(e.target.value)} style={{ width: 150 }} />
        <button onClick={() => act({ type: "launch", package: pkg })}>启动</button>
        <button onClick={() => act({ type: "stop", package: pkg }, false)}>停止</button>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="输入文字（中文走粘贴）" />
        <button disabled={!text} onClick={() => act({ type: "text", text })}>输入</button>
        <span className="grow" />
        <button onClick={onClose}>关闭</button>
      </div>
      {obs && (
        <div className="observe-meta hint">
          前台：{obs.foreground ?? "?"} · 共 {obs.timings.totalMs}ms（截图 {obs.timings.screencapMs ?? "-"}ms，
          UI 树 {obs.timings.dumpMs ?? "-"}ms，前台 {obs.timings.foregroundMs ?? "-"}ms）
          {obs.tree && ` · ${obs.tree.nodes.length} 个节点`}
          {obs.treeLines && ` · 文本 ${obs.treeLines.length} 字符`}
        </div>
      )}
      <div className="observe-body">
        <div className="observe-shot">
          {obs?.screenshotB64 ? (
            <div className="shot-wrap">
              <img src={`data:image/png;base64,${obs.screenshotB64}`} onClick={clickShot} title="点击即在手机上点这里"
                onLoad={(e) => setShotSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
              {hover && screen && (
                <div
                  className="shot-hl"
                  style={{
                    left: `${(hover.bounds.left / screen.w) * 100}%`,
                    top: `${(hover.bounds.top / screen.h) * 100}%`,
                    width: `${((hover.bounds.right - hover.bounds.left) / screen.w) * 100}%`,
                    height: `${((hover.bounds.bottom - hover.bounds.top) / screen.h) * 100}%`,
                  }}
                />
              )}
            </div>
          ) : (
            <div className="empty">{obs?.screenshotError ?? "点 Observe 看一眼手机"}</div>
          )}
        </div>
        <div className="observe-tree">
          <div className="row">
            <button className={view === "lines" ? "primary" : ""} onClick={() => setView("lines")}>模型看到的文本</button>
            <button className={view === "nodes" ? "primary" : ""} onClick={() => setView("nodes")}>节点（点击即点按）</button>
          </div>
          {obs?.treeError && <div className="hint" style={{ color: "var(--bad)" }}>{obs.treeError}</div>}
          {view === "lines" ? (
            <pre className="tree-lines">{obs?.treeLines ?? ""}</pre>
          ) : (
            <div className="tree-nodes">
              {nodes.map((n) => (
                <div key={n.idx} className="tree-node" onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(null)}
                  onClick={() => tapNode(n)}>
                  <span className="hint">[{n.idx}] {n.class.split(".").pop()}</span>
                  {n.id && <span className="hint"> #{n.id.split(":id/").pop()}</span>}
                  {n.text && <span> “{n.text}”</span>}
                  {n.desc && n.desc !== n.text && <span className="hint"> desc={n.desc}</span>}
                  {n.clickable && <span className="tag">click</span>}
                  {n.scrollable && <span className="tag">scroll</span>}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="observe-log">
          {log.map((l, i) => <div key={i} className="hint">{l}</div>)}
        </div>
      </div>
    </div>
  );
}
