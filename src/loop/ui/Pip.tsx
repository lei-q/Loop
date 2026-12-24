import { useRef, useState } from "react";
import { loop, skillTitle } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "./Screen";
import { TakeoverControls } from "./NavBar";
import { QualityPill } from "./Quality";
import { SoundButton } from "./Sound";
import { PhoneTools, TAKEOVER_HINT, useClipKeys, useIdleRelease } from "./Clip";
import { I, Ico } from "./icons";
import { startTeach, useTeach } from "./Teach";
import { WaitBack } from "./WaitBack";

/** 画中画 (UI_SPEC §5.12): look, take over (Loop pauses), hand back (Loop resumes). */
export function Pip({ ctx, phoneId, onClose, embedded = false }: { ctx: Ctx; phoneId: string; onClose: () => void; embedded?: boolean }) {
  const p = ctx.phones.find((x) => x.id === phoneId);
  const owner=ctx.remoteControl[phoneId];
  const taken = ctx.taken.includes(phoneId)&&!owner;
  const [busy, setBusy] = useState(false);
  // 放大 (the picture is small at 312 px) and 拖动: the header moves the window, and it stays where it was put.
  const [big, setBig] = useState(() => localStorage.getItem("loop.pip.big") === "1");
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const toggleBig = () => setBig((b) => { localStorage.setItem("loop.pip.big", b ? "0" : "1"); return !b; });
  const teach = useTeach();
  const teaching = teach.phoneId === phoneId;
  useClipKeys(ctx, p?.serial, taken);
  useIdleRelease(ctx, p?.id, taken);
  if (!p) return null;
  const toggle = async () => {
    setBusy(true);
    try {
      await loop.takeover(p.id, !taken);
      ctx.toast(taken ? `已交还给 Loop · ${p.name} 继续` : `你在接管 ${p.name}，Loop 暂停`);
      ctx.refresh();
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  const i = ctx.phones.indexOf(p);
  return (
    <div data-file-target={p?.id} className={`pip${big ? " big" : ""}${embedded ? " embedded" : ""}`} style={embedded ? undefined : { transform: `translate(${pos.x}px, ${pos.y}px)` }}>
      <div className="hd" title="按住拖动"
        onPointerDown={(e) => { if ((e.target as HTMLElement).closest("button")) return; drag.current = { x: e.clientX, y: e.clientY, px: pos.x, py: pos.y }; e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => { const d = drag.current; if (d) setPos({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y }); }}
        onPointerUp={() => { drag.current = null; }}>
        <span className="pip-l">{String.fromCharCode(65 + i)}</span>
        <div className="pip-id">
          <b title={p.name}>{p.name}</b>
          <span className="sub"><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>{p.city && <span title={p.city}>{p.city}</span>}</span>
        </div>
        <SoundButton ctx={ctx} serial={p.serial} name={p.name} variant="icon" />
        <QualityPill ctx={ctx} phone={p} />
        <button type="button" className="ibtn" title={big ? "缩小" : "放大"} onClick={toggleBig}><Ico d={big ? I.shrink : I.expand} size={15} /></button>
        <button type="button" className="ibtn" title="关闭" onClick={onClose}><Ico d={I.close} size={16} /></button>
      </div>
      <div className="phone-fit">
        <div className={`phone ${teaching ? "teach" : taken ? "taken" : ""}`}><div className="scr"><Screen serial={p.serial} interactive={taken} cloud={p.cloud} quality={p.quality} /></div></div>
      </div>
      <div className="ft">
        <WaitBack phone={p} />
        <div className="say">
          {owner ? "接管端 · "+owner+"，当前仅查看" : teaching ? "示范中：像平时一样在画面上做一遍，Loop 在旁边记下每一步。" : taken ? `${TAKEOVER_HINT}完成后交还。` : p.running ? `正在${p.running}` : p.next ? `接下来：${p.next}` : "空闲"}
        </div>
        {!teaching && (
          <div className="row2" style={{ gap: 8 }}>
            <button className={`btn wide ${taken ? "pri" : "or"}`} style={{ flex: 1 }} disabled={busy||!!owner} onClick={toggle}>{taken ? "交还给 Loop" : <><Ico d={I.hand} size={16} />接管</>}</button>
            {!owner && !p.cloud && !teach.phoneId && <button className="btn wide teach-b" style={{ width: "auto" }} title="它不会的，你做一遍教它：每一步记成流程" onClick={() => startTeach(ctx, p.id)}><Ico d={I.record} size={15} />示范</button>}
            <button className="btn gh" onClick={() => { ctx.go({ page: "phones", id: p.id }); onClose(); }}>设备</button>
            <button className="btn gh" onClick={() => { ctx.go({ page: "phones", id: p.id, tab: "sched" }); onClose(); }}>日程</button>
          </div>
        )}
        {taken && <TakeoverControls serial={p.serial} cloud={p.cloud} />}
        {taken && <PhoneTools ctx={ctx} serial={p.serial} name={p.name} phoneId={p.id} taken sound={false} />}
      </div>
    </div>
  );
}

export { skillTitle };
