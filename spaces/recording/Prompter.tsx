import { useEffect, useRef, useState } from "react";
import { blank, type Project, type Scene } from "./model";

export function Prompter({
  project: p,
  scene,
  change,
  patch,
  active,
  locked,
  compact,
  onFloat,
}: {
  project: Project;
  scene: Scene;
  change: (patch: Partial<Project>) => void;
  patch: (data: Partial<Scene>) => void;
  active: boolean;
  locked: boolean;
  compact: boolean;
  onFloat?(): void;
}) {
  const [run, scroll] = useState(false);
  const [outline, edit] = useState<string>();
  const box = useRef<HTMLTextAreaElement>(null);
  const previous = useRef(scene.id);
  const resume = useRef(false);
  const lines = (outline || "")
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  useEffect(() => {
    resume.current = !p.outline && active && previous.current !== scene.id;
    previous.current = scene.id;
    if (box.current && !resume.current) box.current.scrollTop = 0;
    scroll(false);
  }, [scene.id]);
  useEffect(() => {
    if (active && box.current && !resume.current) box.current.scrollTop = 0;
    if (active) resume.current = false;
    // Scrolling is an explicit prompter action. Starting a recording must not
    // unexpectedly move the script while the user is still preparing.
    scroll(false);
  }, [active]);
  useEffect(() => {
    const el = box.current;
    if (!run || !el || outline != null) return;
    let previous = performance.now(),
      top = el.scrollTop;
    const timer = setInterval(() => {
      const now = performance.now();
      if (Math.abs(el.scrollTop - top) > 2) top = el.scrollTop;
      top += ((now - previous) * p.speed) / 1000;
      previous = now;
      el.scrollTop = top;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) scroll(false);
    }, 32);
    return () => clearInterval(timer);
  }, [run, p.speed, outline]);
  return (
    <div className="rec-panel rec-script">
      <div className="rec-row" data-tauri-drag-region={compact ? "" : undefined}>
        <h2 data-tauri-drag-region={compact ? "" : undefined}>提词器</h2>
        {onFloat && (
          <button className="btn sm" onClick={onFloat}>
            {compact ? "展开工作台" : "悬浮"}
          </button>
        )}
      </div>
      {outline !== undefined ? (
        <>
          <div className="rec-note">每行一个标题，将按顺序加入时间轴。</div>
          <textarea
            autoFocus
            aria-label="分段大纲"
            placeholder={"开场介绍\n产品演示\n总结"}
            value={outline}
            onChange={(e) => edit(e.target.value)}
          />
          <div className="rec-row">
            <button className="btn sm" onClick={() => edit(undefined)}>
              取消
            </button>
            <button
              className="btn pri"
              disabled={locked || !lines.length}
              onClick={() => {
                const scenes = lines.map((line) => blank(line, line));
                const empty = !scene.take && !scene.title && !scene.script;
                change({
                  outline: true,
                  current: scenes[0].id,
                  scenes: [...p.scenes.filter((s) => !empty || s !== scene), ...scenes],
                });
                edit(undefined);
              }}
            >
              添加 {lines.length} 段
            </button>
          </div>
        </>
      ) : (
        <>
          {!compact && (
            <div className="rec-row">
              <select
                aria-label="分段方式"
                disabled={locked}
                value={p.outline ? "outline" : "free"}
                onChange={(e) => change({ outline: e.target.value === "outline" })}
              >
                <option value="free">自由分段</option>
                <option value="outline">按大纲录制</option>
              </select>
              <button className="btn sm" disabled={locked} onClick={() => edit("")}>
                导入大纲
              </button>
            </div>
          )}
          <input
            aria-label="段落标题"
            placeholder={"第 " + (p.scenes.indexOf(scene) + 1) + " 段的标题"}
            value={scene.title}
            onChange={(e) => patch({ title: e.target.value })}
          />
          <textarea
            ref={box}
            aria-label="本段提词"
            className={run ? "scrolling" : ""}
            style={{ fontSize: p.font }}
            value={scene.script}
            onChange={(e) => patch({ script: e.target.value })}
            placeholder="写下本段大纲或逐字稿…"
          />
          <div className="rec-row">
            <button
              className="btn sm"
              onClick={() => {
                if (
                  !run &&
                  box.current &&
                  box.current.scrollTop + box.current.clientHeight >= box.current.scrollHeight - 1
                )
                  box.current.scrollTop = 0;
                scroll(!run);
              }}
            >
              {run ? "停滚" : "滚动"}
            </button>
            <input
              type="range"
              aria-label="滚动速度"
              min={8}
              max={110}
              value={p.speed}
              onChange={(e) => change({ speed: +e.target.value })}
            />
            <span>{p.speed} px/s</span>
          </div>
          {!compact && (
            <div className="rec-row">
              <label htmlFor="rec-font">字号</label>
              <input
                id="rec-font"
                type="range"
                min={16}
                max={52}
                value={p.font}
                onChange={(e) => change({ font: +e.target.value })}
              />
              <span>{p.font} px</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
