import type { Ctx } from "../LoopApp";
import { loop, type SpaceDef } from "../api";
import { Sheet } from "../ui/Sheet";

/** 空间商店 (prototype `#spSheet`). A space is only a view: removing it loses nothing. */
export function SpaceStore({ ctx, installed, catalog, onChange, onClose }: {
  ctx: Ctx; installed: string[]; catalog: SpaceDef[]; onChange: (l: string[]) => void; onClose: () => void;
}) {
  const set = async (s: SpaceDef, on: boolean) => {
    try {
      onChange(await loop.setSpace(s.id, on));
      ctx.toast(on ? `已安装「${s.name}」空间 · 已出现在左侧` : `已移除「${s.name}」· 数据都还在`);
    } catch (e) {
      ctx.toast(String(e), true);
    }
  };
  return (
    <Sheet icon="◆" title="空间" sub="为一个垂直场景打包好的流程和工作台。不装它 Loop 照样能做；装了它，这类事有专属的工作台。" width={860} onClose={onClose}>
      {!catalog.length && <p className="dim">此版本未打包业务空间，仍可使用对话、手机和任务。</p>}
      <div className="spc">
        {catalog.map((s) => {
          const on = installed.includes(s.id);
          return (
            <div key={s.id} className={`spo ${on ? "inst" : ""}`}>
              <div className="h">
                <span className="sq" style={{ background: `color-mix(in srgb, ${s.color} 18%, transparent)`, color: s.color }}>{s.short.slice(0, 1)}</span>
                <div><b>{s.name}</b><small>{s.desc}</small></div>
              </div>
              <ul>{s.features.map((f) => <li key={f}>{f}</li>)}</ul>
              {on
                ? <button className="btn sm" onClick={() => set(s, false)}>已安装 · 移除</button>
                : <button className={`btn sm ${s.available ? "pri" : ""}`} disabled={!s.available} onClick={() => set(s, true)}>{s.available ? "安装空间" : "即将推出"}</button>}
            </div>
          );
        })}
      </div>
      <div className="dim" style={{ fontSize: 12, lineHeight: 1.6 }}>空间只是一层视图：它用的流程、账号和记忆是同一套。移除空间不会丢任何数据。</div>
    </Sheet>
  );
}
