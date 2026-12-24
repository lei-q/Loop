import {useState,useRef} from "react";
import type { Ctx, Nav } from "../LoopApp";
import { loop, type SpaceDef } from "../api";
import { Sheet } from "../ui/Sheet";

/** 空间商店 (prototype `#spSheet`). Installed capabilities are also available outside their pages. */
export function SpaceStore({ ctx, resume, installed, catalog, onChange, onClose }: {
  ctx: Ctx; installed: string[]; catalog: SpaceDef[]; resume?:Nav; onChange: (l: string[], resume?:Nav) => void; onClose: () => void;
}) {
  const [busy,wait]=useState(false);
  const cancelled=useRef(false);
  const set = async (s: SpaceDef, on: boolean) => {
    if(busy)return;
    wait(true);
    try {
      onChange(await loop.setSpace(s.id, on),on && !cancelled.current && resume?.id===s.id ? resume:undefined);
      ctx.refresh();
      ctx.toast(on ? `已安装「${s.name}」空间 · 已出现在左侧` : `已移除「${s.name}」· 数据都还在`);
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {wait(false)}
  };
  return (
    <Sheet icon="◆" title="空间" sub="安装后，LOOP 可在「今天」和「对话」中使用相应能力。进入空间可做专业分析与微调。" width={860} onClose={()=>{cancelled.current=true;onClose()}}>
      {!catalog.length && <p className="dim">此版本未打包业务空间，仍可使用对话、手机和任务。</p>}
      <div className="spc">
        {catalog.filter(s=>!resume?.id||s.id===resume.id).map((s) => {
          const on = installed.includes(s.id);
          return (
            <div key={s.id} className={`spo ${on ? "inst" : ""}`}>
              <div className="h">
                <span className="sq" style={{ background: `color-mix(in srgb, ${s.color} 18%, transparent)`, color: s.color }}>{s.short.slice(0, 1)}</span>
                <div><b>{s.name}</b><small>{s.desc}</small></div>
              </div>
              <ul>{s.features.map((f) => <li key={f}>{f}</li>)}</ul>
              {on
                ? <button className="btn sm" disabled={busy} onClick={() => set(s, false)}>已安装 · 移除</button>
                : <button className={`btn sm ${s.available ? "pri" : ""}`} disabled={!s.available||busy} onClick={() => set(s, true)}>{s.available ? resume ? "安装并继续"+(resume.tab==="accounts"?"横向对比":"") : "安装空间" : "即将推出"}</button>}
            </div>
          );
        })}
      </div>
      <div className="dim" style={{ fontSize: 12, lineHeight: 1.6 }}>移除会保留账号、草稿和记录。移除创意仅隐藏橱窗，要停止收录请在「设置 → 飞书收录」断开连接。移除社媒运营会暂停持续复盘和计划内待采集任务。已单独授权的日程和已提交的发布请在「今天」管理。</div>
    </Sheet>
  );
}
