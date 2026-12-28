import {blocked, linkLabel} from "./ui/DeviceHealth";
import { useEffect, useState } from "react";
import type { SpaceProps } from "../../spaces/sdk";
import type { Ctx } from "./LoopApp";
import { loop, type PhoneView } from "./api";
import { invoke } from "./transport";
import { Screen } from "./ui/Screen";
import { useIdleRelease } from "./ui/Clip";
import { TakeoverControls } from "./ui/NavBar";
import { defaultAvatarStyle } from "./ui/Platform";
import platforms from "./platforms.json";

function Mirror({ctx, phone}: {ctx: Ctx; phone: PhoneView}) {
  const [mine, setMine] = useState(false);
  const [offline, setOffline] = useState<boolean>();
  const held = ctx.taken.includes(phone.id);
  useEffect(() => {
    let active = true;
    if (held) loop.takeoverHolders().then(list => {
      if (active) setMine(list.some(h => h.phoneId === phone.id && h.client.id === "desktop"));
    }).catch(() => { if (active) setMine(false); });
    else setMine(false);
    return () => { active = false; };
  }, [phone.id, held, ctx.taken]);
  const interactive = held && mine;
  useIdleRelease(ctx, phone.id, interactive);
  async function toggle() {
    try {
      await loop.takeover(phone.id, !interactive);
      ctx.refresh();
    } catch (err) { ctx.toast(String(err), true); }
  }
  if(blocked(phone))return <div className="dh-blocked">{linkLabel(phone.linkState)}</div>;
  return <>
    <div className="phone-fit">
      <div className="phone"><div className="scr">
        <Screen serial={phone.serial} cloud={phone.cloud} quality={phone.quality} interactive={interactive} onOffline={setOffline}/>
      </div></div>
    </div>
    {interactive && <TakeoverControls serial={phone.serial} cloud={phone.cloud} autoType={false} />}
    <div className="pbot"><span className={offline===false?"pd":"pd or"}/>{offline===undefined?"投屏连接中":offline?"投屏离线":interactive ? "你在操作 · Loop 已暂停" : held ? "手机使用中" : "实时投屏"}
      <button className="plain" onClick={()=>ctx.pip(phone.id)}>放大</button>
      <button className="btn sm" disabled={!!ctx.remoteControl[phone.id]} onClick={toggle}>{interactive ? "交还给 Loop" : "接管"}</button>
    </div>
  </>;
}

export function conversationBridge(ctx: Ctx): NonNullable<SpaceProps["conversation"]> {
  return {
    preview: import.meta.env.DEV && "__mockEmit" in window,
    addPhone: ctx.addPhone,
    defaultAvatarStyle,
    appName: pkg => pkg === "com.tencent.mm" ? "微信" : pkg==="com.tencent.tim"?"TIM":platforms.find(p => p.package === pkg)?.name ?? pkg,
    mirror(id) {
      const phone = ctx.phones.find(p => p.id === id);
      return phone ? <Mirror key={id} ctx={ctx} phone={phone}/> : null;
    },
    read: phoneId => invoke("loop_business_read", {phoneId}),
    open: screen => invoke("loop_business_open", {screen}),
    held: id => ctx.taken.includes(id),
    async release(id) {
      const holder = (await loop.takeoverHolders()).find(h=>h.phoneId===id);
      if (!holder) return;
      if (holder.client.id!=="desktop") throw Error("手机正在被其他操作使用，请等待交还。");
      await loop.takeover(id,false);
      ctx.refresh();
    },
    host: (screen,limit) => invoke("loop_business_host", {screen,limit}),
    stopHosting: session => invoke("loop_business_stop_hosting", {session}),
    write: (expected, text, send, replace, session) => invoke("loop_business_write", {expected,text,send,replace,session}),
  };
}
