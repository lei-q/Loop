import { useState } from "react";
import { loop, skillTitle } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "./Screen";
import { TakeoverControls } from "./NavBar";
import { QualityPicker } from "./Quality";
import { SoundButton } from "./Sound";
import { ClipButtons, useClipKeys, useDropToPhone } from "./Clip";

/** 画中画 (UI_SPEC §5.12): look, take over (Loop pauses), hand back (Loop resumes). */
export function Pip({ ctx, phoneId, onClose }: { ctx: Ctx; phoneId: string; onClose: () => void }) {
  const p = ctx.phones.find((x) => x.id === phoneId);
  const taken = ctx.taken.includes(phoneId);
  const [busy, setBusy] = useState(false);
  useClipKeys(ctx, p?.serial, taken);
  useDropToPhone(ctx, p?.id, taken);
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
    <div className="pip">
      <div className="hd">
        <span className="mono dim">{String.fromCharCode(65 + i)}</span>
        <b>{p.name}</b>
        <span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>
        <span className="dim" style={{ fontSize: 11 }}>{p.city ?? ""}</span>
        <span style={{ flex: 1 }} />
        <SoundButton ctx={ctx} serial={p.serial} name={p.name} small />
        <QualityPicker ctx={ctx} phone={p} small />
        <button className="btn sm gh" onClick={onClose}>✕</button>
      </div>
      <div className={`phone ${taken ? "taken" : ""}`}><div className="scr"><Screen serial={p.serial} interactive={taken} cloud={p.cloud} quality={p.quality} /></div></div>
      <div className="ft">
        <div className="say">
          {taken ? "你在接管：直接在画面上点和滑，右键返回；⌘V 粘贴到手机，⌘C 复制回电脑。完成后交还。" : p.running ? `正在${p.running}` : p.next ? `接下来：${p.next}` : "空闲"}
        </div>
        <div className="row2">
          <button className={`btn ${taken ? "pri" : "or"}`} disabled={busy} onClick={toggle}>{taken ? "交还给 Loop" : "接管"}</button>
          <button className="btn gh" onClick={() => { ctx.go({ page: "phones", id: p.id }); onClose(); }}>看日程</button>
        </div>
        {taken && <TakeoverControls serial={p.serial} cloud={p.cloud} />}
        {taken && <div className="row2"><ClipButtons ctx={ctx} serial={p.serial} phoneId={p.id} /></div>}
      </div>
    </div>
  );
}

export { skillTitle };
