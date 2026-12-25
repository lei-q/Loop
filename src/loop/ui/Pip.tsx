import { useState } from "react";
import { loop, type PhoneView } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "./Screen";
import { TakeoverControls } from "./NavBar";
import { QualityPill } from "./Quality";
import { SoundIcon } from "./Sound";
import { PhoneTools, TAKEOVER_HINT, useClipKeys, useIdleRelease } from "./Clip";
import { I, Ico } from "./icons";
import { PipFrame } from "./PipFrame";
import { WaitBack } from "./WaitBack";

export interface PipState {
  phone: PhoneView;
  index: number;
  owner?: string;
  taken: boolean;
  teachingId: string | null;
  playing: boolean;
  soundBusy: boolean;
  theme: Ctx["theme"];
  reveal?: number;
}

export type PipAction =
  | { type: "close" | "refresh" | "teach" | "sound" | "files" | "device" | "schedule" }
  | { type: "toast"; msg: string; err?: boolean };

export function PipPanel({ state, act, mode }: {
  state: PipState;
  act: (action: PipAction) => void;
  mode: "desktop" | "embedded" | "preview";
}) {
  const { phone: p, index, owner, taken, teachingId } = state;
  const ctx = {
    toast: (msg: string, err?: boolean) => act({ type: "toast", msg, err }),
    refresh: () => act({ type: "refresh" }),
    files: () => act({ type: "files" }),
  };
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const teaching = teachingId === p.id;
  useClipKeys(ctx, p.serial, taken);
  useIdleRelease(ctx, p.id, taken);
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
  return (
    <PipFrame phoneId={p.id} mode={mode} reveal={state.reveal}
      tone={p.waitingBack || offline ? "error" : p.needsYou || taken ? "need" : "ok"}
      busy={busy || teaching || taken} status={p.name + (offline || p.waitingBack ? " · 已断开" : p.needsYou ? " · 需要你" : "")} onError={(e) => ctx.toast(String(e), true)}
      header={<>
        <span className="pip-l">{String.fromCharCode(65 + index)}</span>
        <div className="pip-id">
          <b title={p.name}>{p.name}</b>
          <span className="sub"><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>{p.city && <span title={p.city}>{p.city}</span>}</span>
        </div>
        <SoundIcon playing={state.playing} busy={state.soundBusy} toggle={() => act({ type: "sound" })} />
        <QualityPill ctx={ctx} phone={p} />
        <button type="button" className="ibtn pip-close" title="关闭" onClick={() => act({ type: "close" })}><Ico d={I.close} size={16} /></button>
      </>}>
      <div className="phone-fit" data-grip={mode !== "embedded" && !taken && !teaching ? "" : undefined}>
        <div className={`phone ${teaching ? "teach" : taken ? "taken" : ""}`}><div className="scr"><Screen onOffline={setOffline} serial={p.serial} interactive={taken} cloud={p.cloud} quality={p.quality} /></div></div>
      </div>
      <div className="ft">
        <WaitBack phone={p} />
        <div className="say">
          {owner ? "接管端 · "+owner+"，当前仅查看" : teaching ? "示范中：像平时一样在画面上做一遍，Loop 在旁边记下每一步。" : taken ? `${TAKEOVER_HINT}完成后交还。` : p.running ? `正在${p.running}` : p.next ? `接下来：${p.next}` : "空闲"}
        </div>
        {!teaching && (
          <div className="row2" style={{ gap: 8 }}>
            <button className={`btn wide ${taken ? "pri" : "or"}`} style={{ flex: 1 }} disabled={busy||!!owner} onClick={toggle}>{taken ? "交还给 Loop" : <><Ico d={I.hand} size={16} />接管</>}</button>
            {!owner && !p.cloud && !teachingId && <button className="btn wide teach-b" style={{ width: "auto" }} title="它不会的，你做一遍教它：每一步记成流程" onClick={() => act({ type: "teach" })}><Ico d={I.record} size={15} />示范</button>}
            <button className="btn gh" onClick={() => act({ type: "device" })}>设备</button>
            <button className="btn gh" onClick={() => act({ type: "schedule" })}>日程</button>
          </div>
        )}
        {taken && <TakeoverControls serial={p.serial} cloud={p.cloud} />}
        {taken && <PhoneTools ctx={ctx} serial={p.serial} name={p.name} phoneId={p.id} taken sound={false} />}
      </div>
    </PipFrame>
  );
}
