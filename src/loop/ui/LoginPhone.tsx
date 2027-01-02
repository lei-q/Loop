import { useEffect, useState } from "react";
import { loop, type PhoneView, type TakeoverHolder } from "../api";
import { listen } from "../transport";
import { Screen } from "./Screen";
import { TakeoverControls } from "./NavBar";
import { UserError } from "./developerMode";

// Only release a takeover acquired here. A paired client can take the phone
// back while the user is signing in, in which case input must stop immediately.
export function useLoginControl(id?: string) {
  const [controlled, setControlled] = useState<string>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    setControlled(undefined);
    if (!id) return;
    const phoneId = id;
    let stopped = false, acquired = false;
    setError("");
    const stop = listen<{phoneId:string; holder:TakeoverHolder | null}>("loop://takeover", ({payload}) => {
      if (stopped || payload.phoneId !== id || payload.holder?.client.id === "desktop") return;
      acquired = false;
      setControlled(undefined);
      setError("手机控制权已变更");
    });
    const release = () => loop.endSetup(id).catch(e => console.warn("释放手机控制权失败", e));
    async function start() {
      const held = (await loop.takeoverHolders()).find(h => h.phoneId === phoneId);
      if (stopped) return;
      if (held?.client.id !== "desktop") {
        await loop.takeover(phoneId, true);
        if (stopped) return release();
        acquired = true;
      }
      setControlled(phoneId);
    }
    start().catch(e => { if (!stopped) setError(String(e)); });
    return () => {
      stopped = true;
      stop.then(unlisten => unlisten()).catch(() => {});
      if (acquired) void release();
    };
  }, [id, attempt]);
  return { active: !!id && controlled === id, error, retry: () => retry(n => n + 1) };
}

export function LoginPhone({ phone, control, onHelp }: {
  phone: PhoneView; control: ReturnType<typeof useLoginControl>; onHelp?: () => void;
}) {
  return <aside className="fr-stage" aria-label="手机画面">
    <div className="fr-phone-name"><b>{phone.name}</b> · {phone.region === "cn" ? "国内" : "海外"}</div>
    <div className="phone-fit">
      <div className="phone"><div className="scr">
        <Screen serial={phone.serial} cloud={phone.cloud} quality={phone.quality} interactive={control.active} onHelp={onHelp}/>
      </div></div>
    </div>
    {control.active ? <TakeoverControls serial={phone.serial} cloud={phone.cloud} autoType={false}/>
      : control.error ? <div role="alert"><UserError error={control.error} /> <button className="btn sm" onClick={control.retry}>重新接管</button></div> : "正在连接…"}
  </aside>;
}
