import {GettingStarted} from "./GettingStarted";
import { useOnboarding } from "../routines/Editor";
import { PlatformPicker, platformName } from "../ui/Platform";
import { useEffect, useState } from "react";
import { loop } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "../ui/Dropdown";
import { AdbInline } from "../ui/Adb";
import { AddPhoneForm } from "../ui/AddSheets";
import { Manual } from "../ui/Diagnose";
import { LoginPhone, useLoginControl } from "../ui/LoginPhone";
import { Icon } from "../ui/icons";
import { Logo } from "../ui/Logo";
import { AccountEntry, AccountSheet, refreshAccount, useAccount, useIndependentChat } from "../ui/Account";
import type { PhoneView } from "../api";

const ways = [
  ["usb", "USB 数据线", "建议首次连接使用。请解锁手机，保持屏幕亮起。"],
  ["wifi", "Wi-Fi", "手机和电脑连接同一 Wi-Fi。首次连接可用配对码，已配对请填连接地址。"],
  ["cloud", "云手机", "使用 vmaos 云手机，无需连接实体设备。"],
] as const;
type Way = typeof ways[number][0];
const steps = ["连接手机", "登录社媒账号", "确认接入"];

function Connect({ ctx, select }: { ctx: Ctx; select: (id: string) => void }) {
  const [way, setWay] = useState<Way>("usb");
  const [existing, setExisting] = useState(ctx.phones[0]?.id ?? "");
  return <AddPhoneForm key={way} ctx={ctx} kind={way} compact onAdded={select}
    frame={(body, button, why, help, busy) => <>
      <section className="fr-panel">
        <h2>连接一部手机</h2>
        {!!ctx.phones.length && <div className="row2">
          <Dropdown value={existing} onChange={setExisting} placeholder="选择已有手机"
            items={ctx.phones.map(p => ({value:p.id, label:p.name, note:p.model ?? p.id}))}/>
          <button className="btn" disabled={busy || !existing} onClick={() => select(existing)}>使用已有手机</button>
        </div>}
        <div className="seg" role="group" aria-label="连接方式">
          {ways.map(([id, name]) => <button key={id} disabled={busy} className={way === id ? "on" : ""}
            aria-pressed={way === id} onClick={() => setWay(id)}>{name}</button>)}
        </div>
        <p>{ways.find(w => w[0] === way)![2]}</p>
        <div className="fr-fields">{body}</div>
        <footer><span>{why}</span>{button}</footer>
      </section>
      <aside className="fr-panel fr-guide">
        <h2>连接指引</h2>
        <AdbInline onOpen={ctx.adb}/>
        {help}
        {way==="usb"&&!help&&<p>手机弹出「允许 USB 调试」时，确认是这台电脑发起的请求，再点允许。没有弹窗时，先检查数据线是否支持传输文件。</p>}
        {way === "cloud" ? <ol>
          <li>在 vmaos 平台创建云手机，确认设备已开机。</li>
          <li>首次使用时，在左侧保存平台提供的 AK 和 SK。</li>
          <li>在「资产 · 云机」中复制云机编号，填入左侧并连接。</li>
        </ol> : <details key={way} className="connect-guide">
          <summary>{way==="usb"?"如何打开 USB 调试？查看分步指引":"如何找到配对码和连接地址？"}</summary>
          <Manual initial={way} only={way === "usb" ? ["usb", "brand"] : ["wifi", "usb"]}/>
        </details>}
        <p>连接成功后，下一步可在手机画面里登录平台，再核对运营安排。</p>
      </aside>
    </>}/>;
}

function Login({ ctx, phone, change, dragWindow }: {
  ctx: Ctx; phone: PhoneView; change: () => void; dragWindow: React.MouseEventHandler;
}) {
  const [platform, setPlatform] = useState("");
  const [installed, setInstalled] = useState(false);
  const [handle, setHandle] = useState("");
  const [persona, setPersona] = useState("");
  const [voice, setVoice] = useState("");
  const [rules, setRules] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(false);
  const control = useLoginControl(phone.id);
  const routine = useOnboarding(ctx,platform);
  const canContinue = control.active && installed && !!platform && !!handle.trim() && !busy;
  const go = async () => {
    if (!canContinue) return;
    setBusy(true);
    try {
      const id = await loop.addAccount(phone.id, phone.region, handle.trim(), persona.trim() || handle.trim(),
        voice, rules.split(/[;；]/).map(x => x.trim()).filter(Boolean), platform);
      await routine.finish(id);
      ctx.refresh();
      ctx.go({ page: "acct", id });
    } catch (e) {
      ctx.toast(String(e), true);
      setBusy(false);
    }
  };

  return <>
    <Header ctx={ctx} step={review ? 3 : 2} dragWindow={dragWindow} busy={busy}/>
    <div className="fr-grid fr-login">
      <section className="fr-panel">
        {review ? <>
          <h2>确认自动执行安排</h2>
          <h3>{platformName(platform)} · {handle.trim()}</h3>
          {routine.node}
          <h3>人设与回复偏好 <small>选填</small></h3>
          <label>人设名字<input value={persona} onChange={e => setPersona(e.target.value)} placeholder={handle.trim()}/></label>
          <label>回复风格<input value={voice} onChange={e => setVoice(e.target.value)} placeholder="用一句话描述性格和语气"/></label>
          <label>回复底线<input value={rules} onChange={e => setRules(e.target.value)} placeholder="多条用分号隔开"/></label>
          <footer>
            <button className="btn" disabled={busy} onClick={() => setReview(false)}>上一步</button>
            <button className="btn pri" disabled={!canContinue || routine.blocked} onClick={go}>{busy ? "接入中…" : "确认接入"}</button>
          </footer>
        </> : <>
          <h2>选择要登录的社媒平台</h2>
          <p>Loop 会检查对应的应用。请在右侧手机上完成安装和登录。</p>
          <PlatformPicker phone={phone.id} value={platform} expanded ready={setInstalled} disabled={!control.active}
            change={id => { setPlatform(id); setHandle(""); }}/>
          <label>账号名<input disabled={!installed} value={handle} onChange={e => setHandle(e.target.value)} placeholder="登录成功后填写 @账号名"/></label>
          <footer><button className="btn" onClick={change}>更换手机</button>
            <button className="btn pri" disabled={!canContinue} onClick={() => setReview(true)}>下一步</button>
          </footer>
        </>}
      </section>
      <LoginPhone phone={phone} control={control} onHelp={change}/>
    </div>
  </>;
}

function Header({ ctx, step, dragWindow, busy }: {
  ctx: Ctx; step: number; dragWindow: React.MouseEventHandler; busy?: boolean;
}) {
  return <header className="fr-header" onMouseDown={dragWindow}>
    <div className="fr-identity">
      <h1><Logo size={24} mood={busy ? "observing" : "idle"}/>首次接入</h1>
      <AccountEntry ctx={ctx} />
    </div>
    <ol aria-label="配置进度">{steps.map((s, i) =>
      <li key={s} aria-current={step === i + 1 ? "step" : undefined} className={i < step - 1 ? "done" : ""}>
        <span>{i < step - 1 ? <Icon name="check" size={14}/> : i + 1}</span>{s}
      </li>)}</ol>
    <button className="btn sm" disabled={busy} onClick={()=>ctx.go({page:"phones",tab:"browser"})}>用浏览器添加账号</button>
    <button className="btn sm gh" disabled={busy} onClick={() => ctx.go({ page:"chat" })}>先和 Loop 聊聊</button>
  </header>;
}

export function FirstRun({ ctx, dragWindow }: { ctx: Ctx; dragWindow: React.MouseEventHandler }) {
  const account = useAccount();
  const connected = account?.loggedIn && account.key === "ok";
  const [stage, setStage] = useState<"checking" | "login" | "devices">("checking");
  const independent = useIndependentChat(stage === "checking" && !connected);
  // Keep the device form mounted if the session changes during setup.
  useEffect(() => {
    if (stage !== "checking") return;
    if (connected || independent) setStage("devices");
    else if (account && independent === false) setStage("login");
  }, [stage, account, connected, independent]);
  // undefined resumes an existing setup, null explicitly requests a different phone.
  const [connecting,connect]=useState(ctx.nav.tab==="connect" || (ctx.phones.length>0&&!ctx.nav.tab));
  const [selected, select] = useState<string | null>();
  const id = selected === undefined ? ctx.phones[0]?.id : selected;
  const phone = ctx.phones.find(p => p.id === id);
  if (stage !== "devices") {
    return <div className="welcome-stage" onMouseDown={e => { if (e.target === e.currentTarget) dragWindow(e); }}>
      {stage === "checking"
        ? <div role="status">正在确认 Loop 账号… <button className="btn sm" onClick={() => refreshAccount()}>重试</button></div>
        : <AccountSheet ctx={ctx} welcome initial={localStorage.getItem("loop-has-account") ? "login" : "register"} onClose={() => setStage("devices")} />}
    </div>;
  }
  if(!connecting)return <GettingStarted key={account?.username} ctx={ctx} dragWindow={dragWindow} connect={()=>connect(true)}/>;
  return <div className="first-workspace">
    {phone ? <Login key={phone.id} ctx={ctx} phone={phone} change={() => select(null)} dragWindow={dragWindow}/> : <>
      <div><Header ctx={ctx} step={1} dragWindow={dragWindow}/>
        <button className="plain" onClick={()=>connect(false)}>← 返回选择目标</button></div>
      {selected ? <div role="status">正在刷新手机列表… <button className="btn sm" onClick={ctx.refresh}>重试</button>
        <button className="btn sm gh" onClick={() => select(null)}>返回选择设备</button></div>
        : <div className="fr-grid"><Connect ctx={ctx} select={select}/></div>}
    </>}
  </div>;
}
