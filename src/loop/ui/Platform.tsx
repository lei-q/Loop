import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { loop } from "../api";
import platforms from "../platforms.json";

export function platformName(id: string) {
  return platforms.find(p => p.id === id)?.name ?? id.replace(/^app:/, "");
}

// Brand silhouettes from Simple Icons (CC0, @iconify-json/simple-icons 1.2.107).
// Channels and Toutiao use local fallback marks. No network requests for account identities.
import marks from "../appMarks.json";
import type { AccountView } from "../api";

export function platformSrc(id: string) {
  const key = platforms.find(p => p.id===id || p.package===id.replace(/^app:/,""))?.id;
  return key ? "data:image/svg+xml," + encodeURIComponent(marks[key as keyof typeof marks]) : undefined;
}

export function AppIcon({ id, size=22, name }: { id:string; size?:number; name?:string }) {
  const label=name || platformName(id), src=platformSrc(id);
  return src ? <img className="app-mark" width={size} height={size} src={src} alt={label} title={label}/>
    : <span className="app-fallback" title={label}>{label}</span>;
}

const avatarKey=(id:string)=>"loop.avatar."+id;
export const avatarSrc=(id:string)=>localStorage.getItem(avatarKey(id))||undefined;
const listen=(fn:()=>void)=>{ window.addEventListener("loop-avatar",fn); return ()=>window.removeEventListener("loop-avatar",fn) };
export async function changeAvatar(id:string,file?:File) {
  if(!file) localStorage.removeItem(avatarKey(id));
  else {
    const img=await createImageBitmap(file);
    const canvas=document.createElement("canvas");
    canvas.width=canvas.height=112;
    const side=Math.min(img.width,img.height);
    canvas.getContext("2d")!.drawImage(img,(img.width-side)/2,(img.height-side)/2,side,side,0,0,112,112);
    img.close();
    localStorage.setItem(avatarKey(id),canvas.toDataURL("image/webp",.88));
  }
  window.dispatchEvent(new Event("loop-avatar"));
}
export function Avatar({a,size=38}:{a:AccountView;size?:number}) {
  const src=useSyncExternalStore(listen,()=>avatarSrc(a.id));
  const hue=Array.from(a.id).reduce((n,c)=>(n*31+c.charCodeAt(0))%360,77);
  return <span className="account-face" style={{width:size,height:size,background:"hsl("+hue+" 34% 32%)",fontSize:size*.42}}>
    {src?<img alt="" src={src}/>:Array.from(a.handle.replace(/^@/,""))[0]||"?"}
    <AppIcon id={a.platform} size={Math.round(size*.52)}/>
  </span>
}

// Pick the account first. Never enumerate a phone's installed apps during setup.
export function PlatformPicker({ phone, value, change, ready, disabled, expanded }: {
  phone: string; value: string; change: (id: string) => void;
  ready: (installed: boolean) => void; disabled?: boolean; expanded?: boolean;
}) {
  const [other, setOther] = useState(value.startsWith("app:"));
  const [pkg, setPkg] = useState(other ? value.slice(4) : "");
  const known = platforms.find(p => p.package === pkg.trim());
  const valid = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$/.test(pkg.trim()) && pkg.trim().length <= 255;
  const pick = (id: string) => {
    if (id !== value) { ready(false); change(id); }
    setOther(!id || id.startsWith("app:"));
  };
  return <div className="social-picker">
    <div className="app-marks" role="group" aria-label="社媒平台">
      {platforms.map(p => <button key={p.id} type="button" title={p.name} aria-label={p.name}
        disabled={!phone || disabled} aria-pressed={p.id === value} onClick={() => pick(p.id)}>
        <AppIcon id={p.id} size={expanded ? 22 : 28}/>{expanded && p.name}
      </button>)}
      <button type="button" disabled={!phone || disabled} aria-pressed={other} onClick={() => pick("")}>其他平台</button>
    </div>
    {other && !value && <div className="app-action">
      <input aria-label="应用包名" placeholder="输入应用包名，如 com.example.social" value={pkg} onChange={e => setPkg(e.target.value)}/>
      <button className="btn sm" disabled={!valid || disabled} onClick={() => pick(known?.id ?? "app:" + pkg.trim())}>检查应用</button>
    </div>}
    {value && phone && <AppSetup key={phone + ":" + value} phone={phone} platform={value} ready={ready} disabled={disabled}/>}
  </div>;
}

type Phase = "checking" | "missing" | "waiting" | "installing" | "installed" | "opened" | "error";

function AppSetup({ phone, platform, ready, disabled }: {
  phone: string; platform: string; ready: (installed: boolean) => void; disabled?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [error, setError] = useState("");
  const active = useRef(false);
  const name = platform === "channels" || platform === "wechat" ? "微信" : platform === "qq" ? "QQ" : platformName(platform);
  const run = (action: "open" | "store" | "check") => loop.socialApp(phone, platform, action);
  const launch = async () => {
    setError("");
    try { await run("open"); setPhase("opened"); }
    catch { setPhase("installed"); setError("无法自动打开，请在手机上手动打开。"); }
  };
  useEffect(() => {
    active.current = !disabled;
    if (disabled && phase === "installing") setPhase("checking");
    let stopped = false;
    let timer: number;
    const waiting = phase === "waiting";
    async function check() {
      try {
        const found = await run("check");
        if (stopped) return;
        if (!found && waiting) { timer = window.setTimeout(check, 3000); return; }
        ready(found);
        setPhase(found ? "installed" : "missing");
        if (found && waiting && !disabled) void launch();
      } catch {
        if (!stopped) { ready(false); setPhase("error"); }
      }
    }
    if (!disabled && (phase === "checking" || waiting)) void check();
    return () => { active.current = false; stopped = true; clearTimeout(timer); };
  }, [phase, disabled]);
  const install = async (local: boolean) => {
    setError("");
    setPhase("installing");
    try {
      if (local) {
        const path = await open({ multiple: false, filters: [{ name: name + " 安卓安装包", extensions: ["apk"] }] });
        if (!active.current) return;
        if (!path) { setPhase("missing"); return; }
        await loop.installApk(phone, path);
        if (!active.current) return;
        if (!await run("check")) throw new Error("未检测到" + name + "，请核对安装包");
        if (!active.current) return;
        ready(true);
        await launch();
      } else {
        await run("store");
        setPhase("waiting");
      }
    } catch (e) {
      setPhase("missing");
      setError(local ? String(e) : "无法打开应用商店，请使用官方 APK 或在手机上手动安装。");
    }
  };
  const message: Record<Phase, string> = {
    checking: "正在检查" + name + "…", error: "检查失败，请确认手机已连接。",
    missing: "手机上还没有" + name, waiting: "请在手机商店确认安装，完成后 Loop 会自动打开" + name,
    installing: "请在手机上确认安装…", installed: name + " 已安装", opened: "已打开" + name + "，请在手机上登录",
  };
  return <div className="app-action" role="status">
    <span title={error}>{error || message[phase]}</span>
    {(phase === "installed" || phase === "opened") && <button className="btn sm" disabled={disabled} onClick={launch}>打开{name}</button>}
    {(phase === "missing" || phase === "waiting") && <>
      <button className="btn sm" disabled={disabled} onClick={() => install(false)}>去商店安装</button>
      <button className="btn sm" disabled={disabled} onClick={() => install(true)}>安装本地 APK</button>
    </>}
    {["error", "missing", "waiting"].includes(phase) && <button className="btn sm gh" onClick={() => {
      setError(""); setPhase("checking");
    }}>重新检测</button>}
  </div>;
}
