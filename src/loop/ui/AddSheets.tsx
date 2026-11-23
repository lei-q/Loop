import { useEffect, useState } from "react";
import { loop } from "../api";
import type { Ctx } from "../LoopApp";
import { Logo } from "./Logo";
import { Sheet } from "./Sheet";
import { Diagnose } from "./Diagnose";

type Dev = { serial: string; online: boolean; model: string | null; state?: string };

/** adb sees the phone but it is not usable yet: say what to do on the phone itself. */
const BLOCKED: Record<string, string> = {
  unauthorized: "还没允许这台电脑调试。看手机屏幕：弹出「允许 USB 调试吗？」时勾选「一律允许」再点「允许」。没有弹窗：拔掉重插；还不行就在手机「开发者选项」里点「撤销 USB 调试授权」，再重新插上。",
  offline: "显示离线。拔掉 USB 线重新插上；还不行，在手机「开发者选项」里把「USB 调试」关掉再打开。",
};

/** 添加手机 (prototype `#addSheet`, for own phones / cloud-phone adb addresses). */
export function AddPhone({ ctx, onClose }: { ctx: Ctx; onClose: () => void }) {
  const [devs, setDevs] = useState<Dev[]>([]);
  const [blocked, setBlocked] = useState<Dev[]>([]);
  const [scanned, setScanned] = useState(false);
  const [serial, setSerial] = useState("");
  const [addr, setAddr] = useState("");
  const [region, setRegion] = useState("cn");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"own" | "cloud">("own");
  const [code, setCode] = useState("");
  const [cloudOk, setCloudOk] = useState<boolean | null>(null);
  const [help, setHelp] = useState(false);
  useEffect(() => { loop.cloudStatus().then((s) => setCloudOk(s.configured)).catch(() => setCloudOk(false)); }, []);
  const known = ctx.phones.map((p) => p.serial);
  const scan = () => loop.listDevices().then((d) => {
    const fresh = d.filter((x) => x.online && !known.includes(x.serial));
    setDevs(fresh);
    setBlocked(d.filter((x) => !x.online && x.state && BLOCKED[x.state] && !known.includes(x.serial)));
    if (!serial && fresh[0]) setSerial(fresh[0].serial);
  }).catch(() => {}).finally(() => setScanned(true));
  useEffect(() => { scan(); }, []);
  const target = addr.trim() || serial;
  const go = async () => {
    setBusy(true);
    try {
      const id = mode === "cloud" ? await loop.addCloudPhone(code.trim(), region, name) : await loop.addPhone(target, region, name);
      ctx.toast(`已添加手机 ${name || id} · 接着在它上面登录小红书、添加账号`);
      ctx.refresh();
      onClose();
      ctx.go({ page: "phones", id });
    } catch (e) {
      ctx.toast(String(e), true);
      if (mode === "own") setHelp(true); // show the step-by-step guide right there
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      icon="📱" title="添加一部手机" sub={`已有 ${ctx.phones.length} 部 · USB、WiFi 或云手机的 adb 地址都可以`} width={780} onClose={onClose}
      foot={<>
        <span className="nt">区域添加后不可更改：它决定了时区、作息和能用的 App</span><span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={(mode === "own" ? !target : !code.trim() || !cloudOk) || busy} onClick={go}>{busy ? (mode === "cloud" ? "建立隧道中…" : "连接中…") : "添加"}</button>
      </>}
    >
      <div className="step">
        <div className="lab">1 · 这部手机在哪个区域<small>决定了时区、作息和能用的 App</small></div>
        <div className="rgc">
          {([["cn", "国内", "中国大陆生态", [["时区", "Asia/Shanghai"], ["适合", "小红书、微信、淘宝…"]]], ["gl", "海外", "Google 生态", [["时区", "按手机所在地"], ["适合", "TikTok、Instagram…（之后接入）"]]]] as const).map(([k, t, s, li]) => (
            <div key={k} className={`rgo ${region === k ? "on" : ""}`} onClick={() => setRegion(k)}>
              <div className="t1">{t} <span className={`rg ${k}`}>{s}</span></div>
              <ul>{li.map(([a, b]) => <li key={a}><span>{a}</span>{b}</li>)}</ul>
            </div>
          ))}
        </div>
      </div>
      <div className="seg" style={{ alignSelf: "flex-start" }}>
        <button className={mode === "own" ? "on" : ""} onClick={() => setMode("own")}>自有手机</button>
        <button className={mode === "cloud" ? "on" : ""} onClick={() => setMode("cloud")}>云机（vmaos）</button>
      </div>
      {mode === "cloud" ? (
        <div className="step">
          <div className="lab">2 · 云机编号<small>在云机平台「资产 · 云机」里能看到，例如 P10001</small></div>
          {cloudOk === false && <div className="dirn" style={{ background: "color-mix(in srgb, var(--orange) 10%, var(--panel2))" }}><span>还没填云机的 AK / SK：先到「设置 → 云机」里填好。</span><button className="btn sm" onClick={() => { onClose(); ctx.go({ page: "settings" }); }}>去设置</button></div>}
          <input className="tin" value={code} onChange={(e) => setCode(e.target.value)} placeholder="云机编号" />
          <div className="dim" style={{ fontSize: 12, lineHeight: 1.6 }}>Loop 会为它建 ADB 会话和 SSH 隧道（每次最长 2 天，到期自动续建），然后像自有手机一样跑技能；画面走 WebRTC。</div>
        </div>
      ) : (
      <div className="step">
        <div className="lab">2 · 选手机<small>连在这台电脑上、还没添加的</small><span style={{ flex: 1 }} /><button className="btn sm gh" onClick={scan}>重新查找</button></div>
        <div className="pick">
          {devs.map((d) => (
            <button key={d.serial} className={`pk ${serial === d.serial && !addr ? "on" : ""}`} onClick={() => { setSerial(d.serial); setAddr(""); }}>
              <span className="ck">{serial === d.serial && !addr ? "✓" : ""}</span>{d.model ?? "手机"}<span className="mono dim" style={{ fontSize: 11 }}>{d.serial}</span>
            </button>
          ))}
        </div>
        {blocked.map((d) => (
          <div key={d.serial} className="dirn" style={{ background: "color-mix(in srgb, var(--orange) 10%, var(--panel2))" }}>
            <span><b>{d.model ?? "有一部手机"}</b> <span className="mono dim" style={{ fontSize: 11 }}>{d.serial}</span> {BLOCKED[d.state ?? ""]}</span>
            <button className="btn sm" onClick={scan}>我弄好了，重新查找</button>
          </div>
        ))}
        {scanned && devs.length === 0 && blocked.length === 0 && (
          <div className="dirn" style={{ background: "color-mix(in srgb, var(--orange) 10%, var(--panel2))", display: "block", lineHeight: 1.75 }}>
            <b>没找到手机。</b>手机插上线不会自己提示，要先在手机上打开「USB 调试」：
            <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
              <li>设置 → 关于手机 → 连续点 7 次「版本号」（出现「已进入开发者模式」）</li>
              <li>回到设置，进入「开发者选项」，打开「USB 调试」</li>
              <li>用能传数据的线连电脑，手机弹出「允许 USB 调试吗？」时勾选「一律允许」，点「允许」</li>
            </ol>
            <span className="dim">做完点右上「重新查找」。不同品牌的位置略有不同，点下面「连不上？一步步排查」看各品牌的说明。</span>
          </div>
        )}
        <input className="tin" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="或填 WiFi / 云手机的 adb 地址，例如 192.168.1.23:5555" />
        <div className="row2">
          {serial && !addr && !serial.includes(":") && (
            <button className="btn sm" disabled={busy} title="让这部手机改用 Wi‑Fi 连接（端口 5555），之后可以拔掉线；手机重启后要再用 USB 连一次" onClick={async () => {
              setBusy(true);
              try { const a = await loop.usbToWifi(serial); setAddr(a); ctx.toast(`已改用无线：${a} · 可以拔掉 USB 线了，再点「添加」`); }
              catch (e) { ctx.toast(String(e), true); }
              finally { setBusy(false); }
            }}>改用无线连接</button>
          )}
          <button className="btn sm gh" onClick={() => setHelp(!help)}>{help ? "收起排查" : "连不上？一步步排查"}</button>
        </div>
        {help && <Diagnose serial={target} />}
      </div>
      )}
      <div className="step">
        <div className="lab">3 · 叫它什么<small>选填，例如「运营机 B」</small></div>
        <input className="tin" value={name} onChange={(e) => setName(e.target.value)} placeholder="手机名字" />
      </div>
      <div className="dirn"><span className="ava"><Logo size={14} /></span><span>添加后，在这部手机上登录小红书，再到「账号」里把账号放进这部手机。一部手机一个人设，可以放同一个人设的多个号。</span></div>
    </Sheet>
  );
}

/** 添加账号: put an account (already logged in on the phone) into a phone, with its persona. */
export function AddAccount({ ctx, phoneId, onClose }: { ctx: Ctx; phoneId?: string; onClose: () => void }) {
  const [phone, setPhone] = useState(phoneId ?? ctx.phones[0]?.id ?? "");
  const p = ctx.phones.find((x) => x.id === phone);
  const [handle, setHandle] = useState("");
  const [persona, setPersona] = useState("");
  const [voice, setVoice] = useState("");
  const [rules, setRules] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (p?.persona && !persona) setPersona(p.persona); }, [phone]);
  const go = async () => {
    if (!p) return;
    setBusy(true);
    try {
      const id = await loop.addAccount(p.serial, p.region, handle, persona || handle, voice, rules.split(/[;；]/).map((x) => x.trim()).filter(Boolean));
      ctx.toast("已添加 · Loop 开始干活，回复会先给你看");
      ctx.refresh();
      onClose();
      ctx.go({ page: "acct", id });
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      icon="＋" title="添加账号" sub="选一部手机 · 在手机上登录好 · 告诉 Loop 这是谁" width={760} onClose={onClose}
      foot={<>
        <span className="nt">默认：每天 07:20 晨检，07:30 / 19:30 读数据，每 2 小时回评论（每条先给我看）</span><span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={!p || !handle.trim() || busy} onClick={go}>添加</button>
      </>}
    >
      <div className="step">
        <div className="lab">1 · 放进哪部手机<small>账号在哪部手机上登录，就选哪部</small></div>
        <div className="pick">
          {ctx.phones.map((x) => (
            <button key={x.id} className={`pk ${phone === x.id ? "on" : ""}`} onClick={() => setPhone(x.id)}>
              <span className="ck">{phone === x.id ? "✓" : ""}</span>{x.name}<span className={`rg ${x.region}`}>{x.region === "cn" ? "国内" : "海外"}</span>
              {x.accounts.length > 0 && <span className="dim" style={{ fontSize: 11 }}>{x.accounts.length} 个号</span>}
            </button>
          ))}
          {ctx.phones.length === 0 && <span className="dim">还没有手机，先到「手机」里添加</span>}
        </div>
      </div>
      <div className="step">
        <div className="lab">2 · 在这部手机上登录账号<small>目前 Loop 只会运营小红书；密码不经过 Loop，登录好后填账号名</small>{p && <><span style={{ flex: 1 }} /><button className="btn sm" onClick={() => ctx.pip(p.id)}>打开手机画面</button></>}</div>
        <div className="plats">
          <span className="pl on">小红书<small>可用</small></span>
          {["抖音", "快手", "B站", "其他平台"].map((n) => <span key={n} className="pl" title="Loop 还没有这个平台的技能，接入后会出现在这里">{n}<small>接入中</small></span>)}
        </div>
        <input className="tin" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@账号名" />
      </div>
      <div className="step">
        <div className="lab">3 · 告诉 Loop 这是谁<small>{p?.persona ? `这部手机的人设是「${p.persona}」，同一部手机建议用同一个人设` : "一部手机一个人设"}</small></div>
        <input className="tin" value={persona} onChange={(e) => setPersona(e.target.value)} placeholder="人设名字" />
        <input className="tin" value={voice} onChange={(e) => setVoice(e.target.value)} placeholder="一句话性格，例如：记录生活和出游的日常，语气温柔随和" />
        <input className="tin" value={rules} onChange={(e) => setRules(e.target.value)} placeholder="底线，用；分开，例如：不露脸；不聊价格和购买" />
      </div>
    </Sheet>
  );
}
