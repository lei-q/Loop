import { useOnboarding } from "../routines/Editor";
import { useBrowser } from "../browser";
import { AppIcon,platformName,AccountPlatformPicker } from "./Platform";
import { LoginPhone, useLoginControl } from "./LoginPhone";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "../transport";
import { AdbState, LiveDevice, loop } from "../api";
import type { Ctx } from "../LoopApp";
import { Logo } from "./Logo";
import { Sheet } from "./Sheet";
import { Diagnose } from "./Diagnose";
import { Icon } from "./icons";

/**
 * What adb sees, kept fresh: every `ms` while shown, and right away once adb is installed
 * (on a fresh computer the first look fails because adb is still downloading).
 */
export function useLiveDevices(ms = 3000): { devs: LiveDevice[] | null; err: string | null; scan: () => void } {
  const [devs, setDevs] = useState<LiveDevice[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const scan = useCallback(() => {
    loop.listDevices().then((d) => { setDevs(d); setErr(null); }).catch((e) => setErr(String(e)));
  }, []);
  useEffect(() => {
    scan();
    const t = setInterval(scan, ms);
    const un = listen<AdbState>("loop://adb", (e) => { if (e.payload.phase === "found") scan(); });
    return () => { clearInterval(t); un.then((u) => u()).catch(() => {}); };
  }, [scan, ms]);
  return { devs, err, scan };
}

/** Why a phone adb sees can't be added yet (null: it can). */
export function stateHint(d: LiveDevice): string | null {
  if (d.online) return null;
  if (d.state === "unauthorized") return "还没允许这台电脑调试：手机弹出「允许 USB 调试吗？」时勾选「一律允许」再点「允许」；没弹窗就拔掉重插，还不行在「开发者选项」里点「撤销 USB 调试授权」再插上";
  if (d.state === "offline") return "离线：拔掉 USB 线重新插上；还不行，在「开发者选项」里把「USB 调试」关掉再打开";
  return `状态：${d.state}`;
}

/** How the phone gets to Loop: `own` = USB list or an address (添加手机 sheet), the rest one each (首次使用). */
export type AddKind = "own" | "usb" | "wifi" | "cloud";

const REGIONS = [["cn", "国内", "中国大陆生态", [["时区", "Asia/Shanghai"], ["适合", "小红书、微信、淘宝…"]]], ["gl", "海外", "Google 生态", [["时区", "按手机所在地"], ["适合", "TikTok、Instagram…"]]]] as const;

/**
 * 添加一部手机, the form itself: region, where the phone is (USB / address / 云机), its name.
 * `onAdded` gets the new phone's id. `frame` lays out the body and the 添加 button (the sheet puts
 * the button in its footer); by default the button goes under the form with why it's greyed out.
 * `onPick` (首次使用) lists the cloud phones already in Loop to use one of them instead.
 */
export function AddPhoneForm({ ctx, kind: fixedKind, compact, onAdded, onPick, frame }: {
  ctx: Ctx; kind?: AddKind; compact?: boolean; onAdded: (id: string) => void; onPick?: (phoneId: string) => void;
  frame?: (body: React.ReactNode, button: React.ReactNode, why: string | null, help: React.ReactNode, busy: boolean) => React.ReactNode;
}) {
  const { devs: live, err: liveErr, scan } = useLiveDevices();
  const [serial, setSerial] = useState("");
  const [addr, setAddr] = useState("");
  const [region, setRegion] = useState("cn");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"own" | "cloud">("own");
  const kind: AddKind = fixedKind ?? mode;
  const [code, setCode] = useState("");
  const [cloudOk, setCloudOk] = useState<boolean | null>(null);
  const [ak, setAk] = useState("");
  const [sk, setSk] = useState("");
  const [help, setHelp] = useState(false);
  /** Name of the phone just added here (the list is empty again, but not for want of a phone). */
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => { loop.cloudStatus().then((s) => setCloudOk(s.configured)).catch(() => setCloudOk(false)); }, []);
  const known = ctx.phones.map((p) => p.serial);
  // Phones adb sees that aren't in Loop yet, not ready ones too (they say what's missing).
  const devs = (live ?? []).filter((d) => d.state !== "absent" && !known.includes(d.serial));
  const usbOnline = devs.filter((d) => d.online && !d.serial.includes(":"));
  const cur = devs.find((d) => d.serial === serial);
  useEffect(() => {
    // Keep a pick while the phone is there; otherwise take the first ready one.
    if (cur) return;
    setSerial((devs.find((d) => d.online) ?? devs[0])?.serial ?? "");
  }, [live]);
  // Still nothing after 10 s: open 连接排查 (with no phone it checks adb and what adb sees).
  const firstEmpty = useRef<number | null>(null);
  useEffect(() => {
    if ((kind !== "own" && kind !== "usb") || added) return;
    if (devs.length > 0) { firstEmpty.current = null; return; }
    firstEmpty.current ??= Date.now();
    const t = setTimeout(() => setHelp(true), Math.max(0, 10_000 - (Date.now() - firstEmpty.current)));
    return () => clearTimeout(t);
  }, [devs.length, kind, added]);
  // Only a phone still in the list counts (an added one drops out of it).
  const picked = cur ? serial : "";
  const target = kind === "wifi" ? addr.trim() : kind === "usb" ? picked : addr.trim() || picked;
  const why = busy ? null
    : kind === "cloud" ? (cloudOk === false ? "先填云机的 AK / SK" : !code.trim() ? "先填云机编号" : null)
    : kind === "wifi" ? (!addr.trim() ? "先填手机的地址" : null)
    : !target ? (devs.length ? "先选一部手机" : kind === "usb" ? "先用 USB 线连上一部手机" : "先连上一部手机，或填地址")
    : (kind === "usb" || !addr.trim()) && cur && !cur.online ? (cur.state === "unauthorized" ? "先在手机上点「允许 USB 调试」" : "这部手机现在连不上")
    : null;
  const go = async () => {
    setBusy(true);
    try {
      const id = kind === "cloud" ? await loop.addCloudPhone(code.trim(), region, name) : await loop.addPhone(target, region, name);
      if (!compact) ctx.toast(`已添加手机 ${name || id} · 接着在它上面登录社媒账号、添加账号`);
      ctx.refresh();
      setAdded(name || cur?.model || target || code.trim());
      setHelp(false);
      setSerial(""); setAddr(""); setName(""); setCode("");
      onAdded(id);
    } catch (e) {
      ctx.toast(String(e), true);
      if (kind !== "cloud") setHelp(true); // show the step-by-step guide right there
    } finally {
      setBusy(false);
    }
  };
  const saveKeys = async () => {
    try { await loop.setCloudKeys(ak.trim(), sk.trim()); setAk(""); setSk(""); setCloudOk((await loop.cloudStatus()).configured); ctx.toast("已保存 · 只存在这台电脑上"); }
    catch (e) { ctx.toast(String(e), true); }
  };
  const toWifi = async (s: string) => {
    setBusy(true);
    try { const a = await loop.usbToWifi(s); setAddr(a); ctx.toast(`已改用无线：${a} · 可以拔掉 USB 线了，再点「添加」`); }
    catch (e) { ctx.toast(String(e), true); }
    finally { setBusy(false); }
  };
  const cloudPhones = ctx.phones.filter((p) => p.cloud);

  const regionStep = compact ? (
    <div className="row2">
      <span className="dim" style={{ fontSize: "var(--text-sm)" }}>区域</span>
      <div className="seg">{REGIONS.map(([k, t, s]) => <button key={k} className={region === k ? "on" : ""} title={s} onClick={() => setRegion(k)}>{t}</button>)}</div>
      <span className="dim" style={{ fontSize: "var(--text-sm)" }}>区域决定时区、作息和可用应用，添加后不能更改</span>
    </div>
  ) : (
    <div className="step">
      <div className="lab">1 · 这部手机在哪个区域<small>决定了时区、作息和能用的 App</small></div>
      <div className="rgc">
        {REGIONS.map(([k, t, s, li]) => (
          <div key={k} className={`rgo ${region === k ? "on" : ""}`} onClick={() => setRegion(k)}>
            <div className="t1">{t} <span className={`rg ${k}`}>{s}</span></div>
            <ul>{li.map(([a, b]) => <li key={a}><span>{a}</span>{b}</li>)}</ul>
          </div>
        ))}
      </div>
    </div>
  );
  const n = (i: number) => (compact ? "" : `${i} · `);

  const deviceList = (
    <div className="pick">
      {devs.map((d) => {
        const hint = stateHint(d);
        const on = serial === d.serial && (kind === "usb" || !addr);
        return (
          <button key={d.serial} className={`pk ${on ? "on" : ""} ${hint ? "bad" : ""}`} onClick={() => { setSerial(d.serial); setAddr(""); }}>
            <span className="ck">{on ? <Icon name="check" size={13}/> : null}</span>{d.model ?? "手机"}<span className="mono dim" style={{ fontSize: "var(--text-xs)" }}>{d.serial}</span>
            {hint && <span className="pk-hint">{hint}</span>}
          </button>
        );
      })}
      {devs.length === 0 && (
        <span className="dim" style={{ fontSize: "var(--text-sm)" }}>
          {added ? `已添加「${added}」。还有别的手机就再插上，会出现在这里` : live === null && !liveErr ? "正在查找…" : liveErr ? "现在查不了手机（adb 还没就绪），装好后会自动再找" : kind === "usb" ? "还没看到新手机：插上 USB 线，在手机上允许「USB 调试」，这里每 3 秒自动刷新" : "没找到新手机：用 USB 连上并在手机上允许「USB 调试」，或在下面填地址"}
        </span>
      )}
      {!compact && devs.length === 0 && !added && live !== null && !liveErr && (
        <div className="dirn" style={{ background: "color-mix(in srgb, var(--orange) 10%, var(--panel2))", display: "block", lineHeight: 1.75, width: "100%" }}>
          <b>手机插上线不会自己提示</b>，要先在手机上打开「USB 调试」：
          <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
            <li>打开手机设置中的关于手机，连续点 7 次「版本号」（出现「已进入开发者模式」）</li>
            <li>回到设置，进入「开发者选项」，打开「USB 调试」</li>
            <li>用能传数据的线连电脑，手机弹出「允许 USB 调试吗？」时勾选「一律允许」，点「允许」</li>
          </ol>
          <span className="dim">不同品牌的位置略有不同，点「连不上？一步步排查」看各品牌的说明。</span>
        </div>
      )}
    </div>
  );

  const source = kind === "cloud" ? (
    <div className="step">
      <div className="lab">{n(2)}云机编号<small>在云机平台「资产 · 云机」里能看到，例如 P10001</small></div>
      {cloudOk === false && (
        <div className="keys">
          <div className="dim" style={{ fontSize: "var(--text-sm)" }}>填写云机平台密钥，密钥只保存在这台电脑上。</div>
          <div className="keys-row">
            <input className="tin" value={ak} onChange={(e) => setAk(e.target.value)} placeholder="Access Key（AK）" />
            <input className="tin" type="password" value={sk} onChange={(e) => setSk(e.target.value)} placeholder="Secret Key（SK）" />
            <button className="btn pri" disabled={!ak.trim() || !sk.trim()} onClick={saveKeys}>保存</button>
          </div>
        </div>
      )}
      {cloudOk && onPick && cloudPhones.length > 0 && (
        <div className="pick">
          {cloudPhones.map((p) => (
            <button key={p.id} className="pk" onClick={() => onPick(p.id)}>
              <span className="ck" />{p.name}<span className="mono dim" style={{ fontSize: "var(--text-xs)" }}>{p.cloud}</span><span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>
              <span className="dim" style={{ fontSize: "var(--text-xs)" }}>已添加 · 用这部</span>
            </button>
          ))}
        </div>
      )}
      <input className="tin" value={code} disabled={cloudOk === false} onChange={(e) => setCode(e.target.value)} placeholder={cloudOk === false ? "填好 AK / SK 后再填云机编号" : "云机编号"} />
      <div className="dim" style={{ fontSize: "var(--text-sm)", lineHeight: 1.5 }}>Loop 会自动续建云手机连接。</div>
    </div>
  ) : kind === "wifi" ? (
    <div className="step">
      <div className="lab">{n(2)}手机的地址<small>手机和电脑在同一个 Wi‑Fi；云手机平台给的 adb 地址也可以</small></div>
      <input className="tin" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="例如 192.168.1.23:5555" />
      <div className="row2" style={{ flexWrap: "wrap" }}>
        <span className="dim" style={{ fontSize: "var(--text-sm)" }}>最稳：先用 USB 线连上，再让它改用无线（之后可以拔线）</span>
        {usbOnline.map((d) => (
          <button key={d.serial} className="btn sm" disabled={busy} title="让这部手机改用 Wi‑Fi 连接（端口 5555），之后可以拔掉线；手机重启后要再用 USB 连一次" onClick={() => toWifi(d.serial)}>
            {d.model ?? d.serial} 改用无线
          </button>
        ))}
        {usbOnline.length === 0 && <span className="dim2" style={{ fontSize: "var(--text-sm)" }}>（现在没有 USB 连着的手机）</span>}
        <span style={{ flex: 1 }} />
        <button className="btn sm gh" onClick={() => setHelp(!help)}>{help ? "收起排查" : "连不上？一步步排查"}</button>
      </div>
      {help && !compact && <Diagnose serial={addr.trim()} />}
    </div>
  ) : (
    <div className="step">
      <div className="lab">{n(2)}选择设备<small>{kind === "usb" ? "已连接到这台电脑" : "连在这台电脑上、还没添加的"}</small><span style={{ flex: 1 }} /><button className="btn sm gh" onClick={scan}>重新查找</button></div>
      {deviceList}
      {kind === "own" && <input className="tin" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="或填 WiFi / 云手机的 adb 地址，例如 192.168.1.23:5555" />}
      <div className="row2">
        {kind === "own" && serial && !addr && !serial.includes(":") && cur?.online && (
          <button className="btn sm" disabled={busy} title="让这部手机改用 Wi‑Fi 连接（端口 5555），之后可以拔掉线；手机重启后要再用 USB 连一次" onClick={() => toWifi(serial)}>改用无线连接</button>
        )}
        <button className="btn sm gh" onClick={() => setHelp(!help)}>{help ? "收起排查" : "连不上？一步步排查"}</button>
      </div>
      {help && !compact && <Diagnose serial={target} />}
    </div>
  );

  const body = (
    <>
      {regionStep}
      {!fixedKind && (
        <div className="seg" style={{ alignSelf: "flex-start" }}>
          <button className={mode === "own" ? "on" : ""} onClick={() => setMode("own")}>自有手机</button>
          <button className={mode === "cloud" ? "on" : ""} onClick={() => setMode("cloud")}>云机（vmaos）</button>
        </div>
      )}
      {source}
      <div className="step">
        <div className="lab">{n(3)}手机名称<small>选填，例如「运营机 B」</small></div>
        <input className="tin" value={name} onChange={(e) => setName(e.target.value)} placeholder="默认使用设备名称" />
      </div>
    </>
  );
  const button = (
    <button className="btn pri" disabled={!!why || busy} onClick={go}>{busy ? (kind === "cloud" ? "建立隧道中…" : "连接中…") : compact ? "连接手机" : "添加"}</button>
  );
  if (frame) return <>{frame(body, button, why, compact && help && <Diagnose serial={target} manual={false} />, busy)}</>;
  return (
    <div className="apf">
      {body}
      <div className="row2">{button}{why && <span className="why">{why}</span>}</div>
    </div>
  );
}

/** 添加手机 (prototype `#addSheet`, for own phones / cloud-phone adb addresses). */
export function AddPhone({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  return (
    <AddPhoneForm
      ctx={ctx}
      onAdded={(id) => { onClose(); ctx.go({ page: "phones", id }); }}
      frame={(body, button, why) => (
        <Sheet
          icon="▯" title="添加一部手机" sub={`已有 ${ctx.phones.length} 部 · USB、WiFi 或云手机的 adb 地址都可以`} width={780} onClose={onClose}
          foot={<>
            <span className="nt">{why ?? "区域添加后不可更改：它决定了时区、作息和能用的 App"}</span><span className="sp" />
            <button className="btn gh" onClick={onClose}>取消</button>
            {button}
          </>}
        >
          {body}
          <div className="dirn"><span className="ava"><Logo size={14} /></span><span>添加后，在这部手机上登录社媒账号，再到「账号」里把账号放进这部手机。每个账号默认使用独立人设。</span></div>
        </Sheet>
      )}
    />
  );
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
    {!web?<p>{webError||"正在读取平台…"}</p>:[false,true].map(global=><section className="web-picker" key={String(global)}>
      <h3>{global?"海外平台":"国内平台"}{global&&!web.proxy?" · 需先配置海外代理":""}</h3>
      <div>{web.sites.filter(s=>s.global===global).map(s=>{
        const b=web.bindings.find(b=>b.platform===s.id);
        return <button key={s.id} onClick={()=>{onClose();ctx.go({page:"phones",tab:"browser",focus:s.id})}}>
          <AppIcon id={s.id} size={27}/>{platformName(s.id)}{b&&<small>已添加</small>}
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
