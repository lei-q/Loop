import { control, type ControlMsg } from "../../lib/api";
import { useTeach } from "./Teach";
import { useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { dispatch, WindowHost, useSurfaceState } from "../desktop/bridge";
import type { Ctx } from "../LoopApp";
import { bindDrops, type Payload } from "./fileDrag";
import { deliver } from "./Files";
import { PipPanel, type PipAction, type PipState } from "./Pip";
import { setSound, useSound } from "./Sound";

type Action =
  | PipAction
  | { type: "drop"; phoneId: string; payload: Payload }
  | { type: "gesture"; serial: string; msg: ControlMsg };

// The main window owns navigation and audio. Only the selected
// phone's view data crosses windows. Decoding and input stay in the preview.
export function Pip({
  ctx,
  phoneId,
  onClose,
  embedded,
  reveal,
}: {
  ctx: Ctx;
  phoneId: string;
  onClose: () => void;
  embedded?: boolean;
  reveal?: number;
}) {
  const sound = useSound();
  const teachingId = useTeach().phoneId;
  const index = ctx.phones.findIndex((p) => p.id === phoneId);
  const phone = ctx.phones[index];
  useEffect(()=>{
    if(!phone){onClose();ctx.toast("手机已移除，已关闭画面",true);}
  },[phoneId,!!phone]);
  if (!phone) return null;
  const owner = ctx.remoteControl[phoneId];
  const state: PipState = {
    phone,
    index,
    owner,
    teachingId,
    reveal,
    theme: ctx.theme,
    taken: ctx.taken.includes(phoneId) && !owner,
    playing: sound.playing === phone.serial,
    soundBusy: sound.busy === phone.serial,
  };
  const act = (action: Action) => {
    switch (action.type) {
      case "close":
        return onClose();
      case "refresh":
        return ctx.refresh();
      case "toast":
        return ctx.toast(action.msg, action.err);
      case "sound":
        return void setSound(ctx, state.playing ? null : phone.serial, phone.name);
      case "gesture":
        if (teachingId === phoneId && state.taken && action.serial === phone.serial) {
          control.taps.forEach(tap => tap([action.serial], action.msg));
        }
        return;
      case "drop":
        return void deliver(ctx, action.payload, [action.phoneId]).catch((e) => ctx.toast(String(e), true));
      case "display":
        ctx.setPhoneDisplay(embedded?"floating":"embedded");
        return;
      case "diagnose":
      case "files":
      case "device":
      case "schedule":
        if (isTauri() && !embedded) {
          const main = getCurrentWindow();
          void main
            .show()
            .then(() => main.unminimize())
            .then(() => main.setFocus())
            .catch((e) => ctx.toast(String(e), true));
        }
        if (action.type === "files") return ctx.files(phoneId);
        ctx.go({ page: "phones", id: phoneId, tab: action.type === "schedule" ? "sched" : action.type==="diagnose"?"diag":undefined });
        onClose();
    }
  };
  if (embedded || !isTauri()) {
    return <PipPanel state={state} act={act} mode={embedded ? "embedded" : "preview"} />;
  }
  return (
    <WindowHost
      panel="phone"
      state={state}
      act={act}
      close={onClose}
      reveal={reveal}
      fail={(e) => {
        onClose();
        ctx.toast("打开手机窗口失败：" + String(e), true);
      }}
    />
  );
}

const send = (action: Action) => dispatch(action);

export function PhoneWindow() {
  const state = useSurfaceState<PipState>();
  useEffect(() => {
    const unbind = bindDrops((payload, _x, _y, end) => {
      const panel = document.querySelector<HTMLElement>(".pip");
      const phoneId = panel?.dataset.fileTarget;
      panel?.classList.toggle("file-hot", !!payload && !end);
      if (end && phoneId && payload) {
        send({ type: "drop", phoneId, payload });
      }
    });
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) send({ type: "close" });
    };
    window.addEventListener("keydown", escape);
    return () => {
      unbind();
      window.removeEventListener("keydown", escape);
    };
  }, []);
  const serial = state?.taken && state.teachingId === state.phone.id ? state?.phone.serial : undefined;
  useEffect(() => {
    if (!serial) return;
    const record = (targets: string[], msg: ControlMsg) => {
      if (targets.includes(serial) && !(msg.t === "touch" && msg.a === 2)) send({ type: "gesture", serial, msg });
    };
    control.taps.add(record);
    return () => {
      control.taps.delete(record);
    };
  }, [serial]);
  if (!state) return null;
  return (
    <div className={`loop ${state.theme}`}>
      <PipPanel key={state.phone.id} state={state} act={send} mode="desktop" />
    </div>
  );
}
