import {blocked, linkLabel} from "./DeviceHealth";
import { useCallback, useEffect, useRef, useState } from "react";
import { loop, type PhoneView } from "../api";
import type { Ctx } from "../LoopApp";
import { Screen } from "./Screen";
import { TakeoverControls } from "./NavBar";
import { QualityPill } from "./Quality";
import { SoundIcon } from "./Sound";
import { MOD, PhoneTools, TAKEOVER_IDLE_MS, useClipKeys, useIdleRelease } from "./Clip";
import { I, Ico, Icon } from "./icons";
import { PipFrame } from "./PipFrame";
import { WaitBack } from "./WaitBack";

export interface PipState {
  phone: PhoneView;
  index: number;
  owner?: string;
  taken: boolean;
  teachingId?: string | null;
  playing: boolean;
  soundBusy: boolean;
  theme: Ctx["theme"];
  reveal?: number;
}

export type PipAction =
  | { type: "close" | "refresh" | "sound" | "files" | "device" | "schedule" | "display" | "diagnose" }
  | { type: "toast"; msg: string; err?: boolean };

function PhoneHelp({ close, teaching }: { close: () => void; teaching: boolean }) {
  const dismiss = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    dismiss.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [close]);
  return <div className="pip-help-layer" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="pip-help" role="dialog" aria-label="操作说明" onKeyDown={e => {
      if (e.key === "Tab") { e.preventDefault(); dismiss.current?.focus(); }
    }}>
      <div className="pip-help-head">
        <strong>操作说明</strong>
        <button className="ibtn" ref={dismiss} aria-label="关闭说明" onClick={close}><Icon name="close" size={16} /></button>
      </div>
      <dl>
        <dt>操作</dt><dd>在画面上点击或拖动，右键返回。</dd>
        <dt>输入</dt><dd>用电脑键盘打字，中文也可粘贴。</dd>
        <dt><kbd>{MOD}V</kbd></dt><dd>把电脑上的文字粘贴到手机。</dd>
        <dt><kbd>{MOD}C</kbd></dt><dd>把手机上选中的文字复制到电脑。</dd>
        <dt>交还</dt><dd>{teaching ? "先结束示范，再交还给 Loop。" : <>点「交还给 Loop」恢复运行。{TAKEOVER_IDLE_MS / 60000} 分钟无操作后自动交还。</>}</dd>
      </dl>
    </div>
  </div>;
}

export function PipPanel({ state, act, mode }: {
  state: PipState;
  act: (action: PipAction) => void;
  mode: "desktop" | "embedded" | "preview";
}) {
  const { phone: p, index, owner, taken } = state;
  const ctx = {
    toast: (msg: string, err?: boolean) => act({ type: "toast", msg, err }),
    refresh: () => act({ type: "refresh" }),
    files: () => act({ type: "files" }),
  };
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const checkConnection = offline || blocked(p) || !!p.waitingBack;
  const [helpFor, setHelpFor] = useState<string | null>(null);
  const helpButton = useRef<HTMLButtonElement>(null);
  const closeHelp = useCallback(() => {
    setHelpFor(null);
    helpButton.current?.focus({ preventScroll: true });
  }, []);
  const canControl = taken && !owner && !blocked(p);
  const help = canControl && helpFor === p.id;
  useEffect(() => { setHelpFor(null); }, [p.id, canControl]);
  useClipKeys(ctx, p.serial, canControl && !help);
  const teaching = taken && state.teachingId === p.id;
  useIdleRelease(ctx, p.id, taken && !teaching);
  const toggle = async () => {
    setBusy(true);
    try {
      await loop.takeover(p.id, !taken);
      ctx.toast(taken ? `已交还给 Loop · ${p.name}` : `你在接管 ${p.name}，Loop 暂停`);
      ctx.refresh();
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <PipFrame phoneId={p.id} mode={mode} reveal={state.reveal}
      tone={checkConnection ? "error" : p.needsYou || taken ? "need" : "ok"}
      busy={busy || taken} status={p.name + (offline || p.waitingBack ? " · 已断开" : p.needsYou ? " · 需要你" : "")} onError={(e) => ctx.toast(String(e), true)}
      header={<>
        <span className="pip-l">{String.fromCharCode(65 + index)}</span>
        <div className="pip-id">
          <b title={p.name}>{p.name}</b>
          <span className="sub">
            {taken && <span className="pip-state" role="status">{teaching ? "示范中" : "接管中"}</span>}
            <span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>
            {p.city && <span title={p.city}>{p.city}</span>}
          </span>
        </div>
        {!blocked(p)&&<SoundIcon playing={state.playing} busy={state.soundBusy} toggle={() => act({ type: "sound" })} />}
        <QualityPill ctx={ctx} phone={p} />
        <button type="button" className="ibtn pip-close" title="关闭" onClick={() => act({ type: "close" })}><Ico d={I.close} size={16} /></button>
      </>}>
      <div className="phone-fit" data-grip={mode !== "embedded" && !taken ? "" : undefined}>
        <div className={`phone ${teaching ? "teach" : taken ? "taken" : ""}`}><div className="scr">{blocked(p)?<div className="dh-blocked">{linkLabel(p.linkState)}</div>:<Screen onOffline={setOffline} serial={p.serial} interactive={canControl && !help} cloud={p.cloud} quality={p.quality} />}</div></div>
      </div>
      <div className="ft">
        <WaitBack phone={p} compact />
        {(owner || (!taken && !checkConnection)) && <div className="say">
          {owner ? "接管端 · "+owner+"，当前仅查看" : p.running ? `正在${p.running}` : p.next ? `接下来：${p.next}` : "空闲"}
        </div>}
        <div className="row2">
          <button className={`btn wide ${taken ? "pri" : "or"}`} disabled={busy||teaching||!!owner||(!taken&&blocked(p))} onClick={toggle}>{teaching ? "示范中" : taken ? "交还给 Loop" : <><Ico d={I.hand} size={16} />接管</>}</button>
          <button className="btn gh" onClick={() => act({ type: "display" })}>{mode==="embedded"?"独立窗口":"侧边查看"}</button>
          <button className="btn gh" onClick={() => act({ type: checkConnection ? "diagnose" : "device" })}>{checkConnection ? "排查" : "设备"}</button>
          <button className="btn gh" onClick={() => act({ type: "schedule" })}>日程</button>
        </div>
        {canControl && <div className="pip-controls">
          <TakeoverControls serial={p.serial} cloud={p.cloud} suspended={help} />
          <div className="pip-transfer">
            <PhoneTools ctx={ctx} serial={p.serial} name={p.name} phoneId={p.id} taken sound={false} />
            <button className="ibtn" aria-label="操作说明" title="操作说明与快捷键" aria-expanded={help}
              aria-haspopup="dialog" ref={helpButton} onClick={() => setHelpFor(p.id)}>
              <Icon name="info" size={16} />
            </button>
          </div>
        </div>}
      </div>
      {help && <PhoneHelp close={closeHelp} teaching={teaching} />}
    </PipFrame>
  );
}
