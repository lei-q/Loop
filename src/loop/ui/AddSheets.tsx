import { useOnboarding } from "../routines/Editor";
import { useBrowser } from "../browser";
import { AppIcon,platformName,AccountPlatformPicker } from "./Platform";
import { LoginPhone, useLoginControl } from "./LoginPhone";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { getTransport, listen, tauriTransport } from "../transport";
import { AdbState, LiveDevice, loop } from "../api";
import type { Ctx } from "../LoopApp";
import { AdbInline } from "./Adb";
import { Sheet } from "./Sheet";
import { Diagnose, Manual } from "./Diagnose";
import { Icon } from "./icons";
import "./phone-setup.css";
import { UserError } from "./developerMode";

function useLiveDevices() {
  const [devices, setDevices] = useState<LiveDevice[] | null>(null);
  const [error, setError] = useState(false);
  const scanning = useRef(false);
  const scan = useCallback(async () => {
    if (scanning.current) return;
    scanning.current = true;
    try { setDevices(await loop.listDevices()); setError(false); }
    catch { setError(true); }
    finally { scanning.current = false; }
  }, []);
  useEffect(() => {
    scan();
    const t = setInterval(scan, 3000);
    const un = listen<AdbState>("loop://adb", (e) => { if (e.payload.phase === "found") scan(); });
    return () => { clearInterval(t); un.then((u) => u()).catch(() => {}); };
  }, [scan]);
  return { devices, error, scan };
}

const ways = { own: "自动查找", wifi: "无线连接", cloud: "云手机" };
type AddKind = keyof typeof ways | "usb";
const wireless = (d: LiveDevice) => d.transport === "tcp" || d.serial.includes(":");

function deviceLabel(d: LiveDevice) {
  if (d.online) return wireless(d) ? "无线已连接" : "USB 已连接";
  return d.state === "unauthorized" ? "等待授权" : "已离线";
}

function connectionError(target: string, paired: string) {
  if (!target) return "请填写手机地址";
  if (!paired) return null;
  const host = paired.slice(0, paired.lastIndexOf(":") + 1);
  const port = target.slice(host.length);
  if (!target.startsWith(host) || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    return "请填写这部手机的连接端口";
  }
  if (Number(port) === Number(paired.slice(host.length))) return "请改用无线调试主页的连接端口";
  return null;
}

/** The setup wizard owns its tabs and guide. The dock uses the same connection and validation logic. */
export function AddPhoneForm({ ctx, kind: fixedKind, compact, onAdded, frame }: {
  ctx: Ctx; kind?: AddKind; compact?: boolean; onAdded: (id: string) => void;
  frame: (body: React.ReactNode, button: React.ReactNode, why: string | null, help: React.ReactNode, busy: boolean) => React.ReactNode;
}) {
  const { devices, error: scanError, scan } = useLiveDevices();
  const [mode, setMode] = useState<AddKind>("own");
  const kind = fixedKind ?? mode;
  const auto = kind === "own" || kind === "usb";
  const [serial, setSerial] = useState("");
  const [addr, setAddr] = useState("");
  const [pairing, setPairing] = useState(false);
  const [pairAddress, setPairAddress] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [paired, setPaired] = useState("");
  const showPairing = kind === "wifi" && pairing;
  const [region, setRegion] = useState("cn");
  const [name, setName] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [cloudOk, setCloudOk] = useState<boolean | null>(null);
  const [ak, setAk] = useState("");
  const [sk, setSk] = useState("");
  const [help, setHelp] = useState(false);
  const [error, setError] = useState("");
  const checkCloud = useCallback(() => {
    setError("");
    setCloudOk(null);
    loop.cloudStatus().then(s => setCloudOk(s.configured)).catch(() => setError("读取云手机配置失败"));
  }, []);
  useEffect(() => { if (kind === "cloud") checkCloud(); }, [kind, checkCloud]);

  const known = ctx.phones.map(p => p.serial);
  const devs = (devices ?? []).filter(d => d.state !== "absent" && !known.includes(d.serial));
  const ready = devs.filter(d => d.online);
  // Never switch to a different phone under a user's pending confirmation.
  const cur = devs.find(d => d.serial === serial);
  useEffect(() => {
    if (auto && !scanError && !serial && ready.length === 1) setSerial(ready[0].serial);
  }, [auto, scanError, serial, ready.length, ready[0]?.serial]);
  const target = kind === "wifi" ? addr.trim() : kind === "cloud" ? code.trim() : serial;
  const why = showPairing ? (!pairAddress.trim() ? "请填写配对地址" : pairCode.length !== 6 ? "请填写 6 位配对码" : null)
    : kind === "cloud" ? (!cloudOk ? "请先配置云手机" : !target ? "请填写云机编号" : null)
    : kind === "wifi" ? connectionError(target, paired)
    : scanError ? "暂时无法查找手机"
    : cur?.online ? null : cur ? deviceLabel(cur) : serial ? "所选手机已断开"
    : ready.length > 1 ? "请选择一部手机" : "等待手机连接";
  const changeMode = (next: AddKind) => { setMode(next); setHelp(false); setError(""); setPairCode(""); };
  const perform = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await fn(); } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const go = () => perform(async () => {
    if (why) return;
    if (showPairing) {
      const address = pairAddress.trim();
      setPairCode("");
      await loop.pairWireless(address, pairCode);
      setPaired(address);
      setPairing(false);
      setAddr(address.slice(0, address.lastIndexOf(":") + 1));
      return;
    }
    const id = kind === "cloud" ? await loop.addCloudPhone(target, region, name.trim())
      : await loop.addPhone(target, region, name.trim());
    const existing = ctx.phones.find(p => p.id === id);
    if (!compact) ctx.toast(existing ? "已重新连接「" + existing.name + "」" : "已添加「" + (name.trim() || (auto && cur?.model) || target) + "」");
    ctx.refresh();
    onAdded(id);
  });
  const saveKeys = () => perform(async () => {
    await loop.setCloudKeys(ak.trim(), sk.trim());
    setAk(""); setSk("");
    setCloudOk((await loop.cloudStatus()).configured);
    ctx.toast("密钥已保存在这台电脑上");
  });
  const toWifi = (d: LiveDevice) => perform(async () => {
    const address = await loop.usbToWifi(d.serial);
    setAddr(address);
    ctx.toast("已填入无线地址，可以拔掉数据线了");
  });
  const needsApproval = devs.some(d => d.state === "unauthorized");
  const single = !compact && auto && cur?.online && devs.length === 1 && !scanError;
  const simple = single && !error;
  useEffect(() => { if (simple) setHelp(false); }, [simple]);
  const showSettings = auto ? !!cur?.online && !scanError : !showPairing && (kind === "wifi" || !!cloudOk);
  const guide = help && (!compact && auto && !devs.length && !scanError
    ? <Manual initial="usb" only={["usb","brand"]}/>
    : <Diagnose key={target} serial={target} manual={!compact} />);
  const body = <fieldset className="phone-setup" disabled={busy} aria-busy={busy}>
    {!fixedKind && <div className="seg connect-ways" role="group" aria-label="连接方式">
      {Object.entries(ways).map(([id, label]) => <button key={id} aria-pressed={kind === id}
        className={kind === id ? "on" : ""} onClick={() => changeMode(id as AddKind)}>{label}</button>)}
    </div>}
    {!compact && scanError && <AdbInline onOpen={ctx.adb}/>}
    {auto ? <div className="pick connect-list" aria-live="polite">
      {scanError ? <strong>暂时无法查找手机，请重新查找</strong>
        : devices === null ? <strong>正在查找新手机…</strong>
        : single ? <div className="connect-device" data-ready="">
          <Icon name="mobile" size={28}/>
          <span><strong>{name.trim() || cur.model || cur.serial}</strong>
            <small>{deviceLabel(cur)}{name.trim() && cur.model ? " · " + cur.model : ""}</small></span>
          <button className="plain" aria-expanded={editing} onClick={() => setEditing(!editing)}>{editing ? "完成" : "改名"}</button>
        </div>
        : !devs.length ? <div className="connect-empty">
          <Icon name="devices" size={32}/>
          <div><strong>{serial ? "所选手机已断开，请重新连接" : "用数据线连接安卓手机和电脑"}</strong>
            <small>打开 USB 调试，Loop 会自动识别手机</small></div>
        </div>
        : <>
          {!cur && <strong>{serial ? "所选手机已断开，请重新连接或选择其他手机" : ready.length > 1 ? "选择要添加的手机" : "已发现新手机"}</strong>}
          {devs.map(d => <button key={d.serial} className="connect-device" aria-pressed={serial === d.serial}
            disabled={!d.online || devs.length === 1 && !!cur} onClick={() => { setSerial(d.serial); setError(""); }}>
            <Icon name="phone" size={26}/>
            <span><strong>{d.model || "安卓手机"}</strong><small>{deviceLabel(d)} · {d.serial}</small></span>
            {serial === d.serial && d.online && <Icon name="check" size={19}/>}
          </button>)}
          {!cur?.online && (needsApproval ? <strong>解锁手机，在「允许 USB 调试吗？」中点「允许」</strong>
            : !ready.length && <strong>请重新插拔数据线，或重启无线连接</strong>)}
        </>}
    </div> : kind === "wifi" ? <>
      {showPairing ? <>
        <small>在手机「开发者选项 → 无线调试」中点「使用配对码配对设备」，保持弹窗打开。</small>
        <label>配对地址<input className="tin" value={pairAddress} onChange={e => { setPairAddress(e.target.value); setError(""); }} placeholder="例如 192.168.1.23:37119"/></label>
        <label>6 位配对码<input className="tin" type="password" inputMode="numeric" autoComplete="off" maxLength={6}
          value={pairCode} onChange={e => { setPairCode(e.target.value.replace(/\D/g, "")); setError(""); }}/></label>
      </> : <>
        {paired && <strong role="status">配对成功，请填入「无线调试」主页的连接端口</strong>}
        <label>连接地址<input className="tin" value={addr} onChange={e => { setAddr(e.target.value); setError(""); }} placeholder="例如 192.168.1.23:5555"/></label>
        {!paired && !compact && <small>手机和电脑连接同一 Wi-Fi，也可填写云手机的 ADB 地址。</small>}
        {!paired && !scanError && ready.filter(d => !wireless(d)).map(d => <button key={d.serial} className="btn"
          title="开启 5555 端口，手机重启后需重新连接" onClick={() => toWifi(d)}>{d.model || d.serial} · 改用无线并填入地址</button>)}
      </>}
      {getTransport() === tauriTransport && <div className="connect-tools"><button className="plain" onClick={() => {
        setError(""); setPairCode(""); setHelp(false);
        if (paired) { setPaired(""); setAddr(""); }
        else setPairing(!pairing);
      }}>{showPairing ? "返回连接地址" : paired ? "连接其他手机" : "首次无线连接？使用配对码（Android 11+）"}</button></div>}
    </> : cloudOk === null ? (error ? <button className="btn" onClick={checkCloud}>重试</button> : "正在读取云手机配置…")
    : !cloudOk ? <>
      <strong>连接 vmaos 云手机</strong>
      <small>首次连接需要平台密钥，仅保存在这台电脑上。</small>
      <input className="tin" value={ak} onChange={e => setAk(e.target.value)} placeholder="Access Key（AK）"/>
      <input className="tin" type="password" value={sk} onChange={e => setSk(e.target.value)} placeholder="Secret Key（SK）"/>
      <button className="btn pri" disabled={!ak.trim() || !sk.trim()} onClick={saveKeys}>保存密钥</button>
    </> : <label>vmaos 云机编号<input className="tin" value={code} onChange={e => { setCode(e.target.value); setError(""); }} placeholder="在「资产 · 云机」中查看，例如 P10001"/></label>}
    {showSettings && <>
      {(!single || editing) && <label>手机名称<input className="tin" value={name} onChange={e => setName(e.target.value)}
        placeholder={(auto && cur?.model) || "自动使用设备名称"}/></label>}
      <div className="connect-region">
        <div>使用区域<small>影响时区和应用，添加后无法更改</small></div>
        <div className="seg" role="group" aria-label="使用区域">
          {["cn","gl"].map(id => <button key={id} aria-pressed={region === id} className={region === id ? "on" : ""}
            onClick={() => setRegion(id)}>{id === "cn" ? "国内" : "海外"}</button>)}
        </div>
      </div>
    </>}
    {error && <div role="alert"><UserError error={error} /></div>}
    {kind !== "cloud" && !showPairing && (!simple || help) && <div className="connect-tools">
      <button className="plain" aria-expanded={help} onClick={() => setHelp(!help)}>
        {help ? "收起指引" : compact ? "检测连接问题" : auto && !devs.length && !scanError ? "如何打开 USB 调试？" : "连接遇到问题？"}</button>
      {auto && <button className="plain" onClick={scan}><Icon name="refresh" size={14}/>重新查找</button>}
    </div>}
    {!compact && guide}
  </fieldset>;
  const button = <button className="btn pri" disabled={!!why || busy} onClick={go}>
    {busy ? (showPairing ? "配对中…" : "处理中…") : showPairing ? "配对" : compact || (kind === "wifi" && paired) ? "连接手机" : "添加手机"}
  </button>;
  return <>{frame(body, button, why, compact && guide, busy)}</>;
}

export function AddPhone({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  return <AddPhoneForm ctx={ctx} onAdded={id => { onClose(); ctx.go({ page: "phones", id }); }}
    frame={(body, button, why, _, busy) => (
      <Sheet icon={<Icon name="mobile"/>} title="添加一部手机" width={520} onClose={() => { if (!busy) onClose(); }}
        foot={<>{why && !busy && <span className="nt">{why}</span>}<span className="sp"/>
          <button className="btn gh" disabled={busy} onClick={onClose}>取消</button>{button}</>}>
        {body}
      </Sheet>
    )}/>;
}

/** 添加账号: put an account (already logged in on the phone) into a phone, with its persona. */
export function AddAccount({ ctx, phoneId, browserPlatform, onClose }: { ctx: Ctx; phoneId?: string; browserPlatform?:string; onClose: () => void }) {
  const [channel,setChannel]=useState(ctx.nav.page==="browser"||!ctx.phones.length?"browser":"phone");
  const {data:web,error:webError}=useBrowser(0,channel==="browser");
  const picker=<div className="web-method" role="group" aria-label="添加方式">
    <button type="button" aria-pressed={channel==="phone"} onClick={()=>setChannel("phone")}>手机</button>
    <button type="button" aria-pressed={channel==="browser"} onClick={()=>{setChannel("browser");setShowPhone(false)}}>浏览器</button>
  </div>;
  const [phone, setPhone] = useState(phoneId ?? ctx.phones[0]?.id ?? "");
  const p = ctx.phones.find((x) => x.id === phone);
  const [platform, setPlatform] = useState(browserPlatform??"");
  const [installed, setInstalled] = useState(false);
  const [showPhone, setShowPhone] = useState(false);
  const control = useLoginControl(showPhone ? p?.id : undefined);
  const [handle, setHandle] = useState("");
  const [persona, setPersona] = useState("");
  const [personaId, setPersonaId] = useState("");
  const [voice, setVoice] = useState("");
  const [rules, setRules] = useState("");
  const [busy, setBusy] = useState(false);
  const routine = useOnboarding(ctx,platform);
  if(channel==="browser")return <Sheet icon="＋" title="添加账号" sub="选择平台，登录后可独立添加，也可以关联已有手机账号。" width={650} onClose={onClose}>
    {picker}
    {!web?<p>{webError ? <UserError error={webError} /> : "正在读取平台…"}</p>:[false,true].map(global=><section className="web-picker" key={String(global)}>
      <h3>{global?"海外平台":"国内平台"}{global&&!web.proxy?" · 需先配置海外代理":""}</h3>
      <div>{web.sites.filter(s=>s.global===global).map(s=>{
        const b=web.bindings.find(b=>b.platform===s.id);
        return <button key={s.id} onClick={()=>{onClose();ctx.go({page:"browser",tab:"add",focus:s.id})}}>
          <AppIcon id={s.id} size={27}/>{platformName(s.id)}{b&&<small>可再添加</small>}
        </button>
      })}</div>
    </section>)}
  </Sheet>;
  const personaChoices = [...new Map((ctx.today?.accounts ?? [])
    .filter((x) => x.personaId && x.personaId !== "dev" && x.personaName)
    .map((x) => [x.personaId, { id: x.personaId, name: x.personaName, handle: x.handle }])).values()];
  const go = async () => {
    if (!p) return;
    setBusy(true);
    try {
      const id = await loop.addAccount(p.id, p.region, handle.trim(), persona || handle, voice, rules.split(/[;；]/).map((x) => x.trim()).filter(Boolean), platform, personaId || undefined);
      await routine.finish(id);
      ctx.refresh();
      onClose();
      if(ctx.nav.page==="browser" && browserPlatform===platform)ctx.go({page:"phones",id:p.id,tab:"browser",accountId:id,focus:platform});
      else ctx.go({ page: "acct", id });
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      icon="＋" title="添加账号" sub={browserPlatform && ctx.nav.page==="browser"?"先在手机上登录。添加后回到浏览器，核对同一账号再关联。":"选择手机和平台，在手机上登录后填写账号名"} width={showPhone ? 1120 : 760} onClose={onClose} closeOnBackdrop={false}
      foot={<>
        <span className="nt">确认后按手机当地时间执行</span><span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={!p || !platform || !installed || !handle.trim() || busy || routine.blocked} onClick={go}>添加</button>
      </>}
    >
      <fieldset disabled={busy} style={{border:0,padding:0,margin:0}}>{picker}</fieldset>
      <div className="account-setup">
        <div className="account-fields">
          <div className="step">
            <div className="lab">1 · 放进哪部手机<small>账号在哪部手机上登录，就选哪部</small></div>
            <div className="pick">
              {ctx.phones.map((x) => (
                <button key={x.id} className={`pk ${phone === x.id ? "on" : ""}`} onClick={() => { if (phone !== x.id) { setPhone(x.id); setPlatform(browserPlatform??""); setInstalled(false); setHandle(""); } }}>
                  <span className="ck">{phone === x.id ? <Icon name="check" size={13}/> : null}</span>{x.name}<span className={`rg ${x.region}`}>{x.region === "cn" ? "国内" : "海外"}</span>
                  {x.accounts.length > 0 && <span className="dim" style={{ fontSize: "var(--text-xs)" }}>{x.accounts.length} 个号</span>}
                </button>
              ))}
              {ctx.phones.length === 0 && <span className="dim">还没有手机，先到「手机」里添加</span>}
            </div>
          </div>
          <div className="step">
            <div className="lab">2 · 选择登录平台<small>请在手机上完成登录</small>{p && <><span style={{ flex: 1 }} /><button className="btn sm" onClick={() => setShowPhone(!showPhone)}>{showPhone ? "收起手机画面" : "打开手机画面"}</button></>}</div>
            <AccountPlatformPicker key={phone} phone={phone} value={platform} ready={setInstalled} disabled={busy || (showPhone && !control.active)}
              change={id => { setPlatform(id); if (platform) setHandle(""); }} />
            <input className="tin" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@账号名" />
          </div>
          <div className="step">
            <div className="lab">3 · 告诉 Loop 这是谁<small>默认创建独立人设，也可以关联已有的人设</small></div>
            {personaChoices.length > 0 && <select className="tin" value={personaId || "__new__"} onChange={(e) => { const id = e.target.value === "__new__" ? "" : e.target.value; setPersonaId(id); setPersona(personaChoices.find((x) => x.id === id)?.name ?? ""); }}>
              <option value="__new__">创建新的人设</option>
              {personaChoices.map((x) => <option key={x.id} value={x.id}>关联「{x.name}」 · {x.handle}</option>)}
            </select>}
            <input className="tin" value={persona} disabled={!!personaId} onChange={(e) => setPersona(e.target.value)} placeholder="人设名字" />
            {personaId && <small className="dim">关联后只共享人设，账号记忆和目标各自独立。</small>}
            <input className="tin" value={voice} disabled={!!personaId} onChange={(e) => setVoice(e.target.value)} placeholder="一句话性格，例如：记录生活和出游的日常，语气温柔随和" />
            <input className="tin" value={rules} disabled={!!personaId} onChange={(e) => setRules(e.target.value)} placeholder="底线，用；分开，例如：不露脸；不聊价格和购买" />
            {personaId && <small className="dim">共享人设的性格和底线请到账号的“人设与记忆”统一修改。</small>}
          </div>
          {platform && routine.node}
        </div>
        {showPhone && p && <LoginPhone key={phone} control={control} phone={p}/>}
      </div>
    </Sheet>
  );
}
