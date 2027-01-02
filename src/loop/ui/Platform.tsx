import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { loop } from "../api";
import platforms from "../platforms.json";
import socialApps from "../socialApps.json";
import { UserError } from "./developerMode";

const socialNames: Record<string, string> = socialApps;
const validPackage = (pkg: string) => /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$/.test(pkg) && pkg.length <= 255;

export function platformName(id: string) {
  const pkg = id.replace(/^app:/, "");
  return platforms.find(p => p.id === id)?.name ?? socialNames[pkg] ?? "其他应用";
}

// Brand silhouettes from Simple Icons (CC0, @iconify-json/simple-icons 1.2.107).
// Channels and Toutiao use local fallback marks. No network requests for account identities.
import marks from "../appMarks.json";
import type { AccountView, PhoneApp } from "../api";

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
const defaultAvatarSheets = ["/default-avatars-a.png", "/default-avatars-b.png"];

export function defaultAvatarStyle(id: string) {
  const hash = Array.from(id).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 17);
  const slot = hash % 50;
  const position = (index: number) => (((6 * (index + .5) / 5) - .5) / 5 * 100).toFixed(2) + "%";
  return {
    backgroundImage: `url(${defaultAvatarSheets[Math.floor(slot / 25)]})`,
    backgroundPosition: `${position(slot % 5)} ${position(Math.floor((slot % 25) / 5))}`,
  };
}

export function Avatar({a,size=38,showPlatform=true}:{a:AccountView;size?:number;showPlatform?:boolean}) {
  const localSrc=useSyncExternalStore(listen,()=>avatarSrc(a.id));
  const src=a.avatarData || localSrc || undefined;
  const hue=Array.from(a.id).reduce((n,c)=>(n*31+c.charCodeAt(0))%360,77);
  return <span className="account-face" style={{width:size,height:size,background:"hsl("+hue+" 34% 32%)",fontSize:size*.42}}>
    {src?<img alt="" src={src}/>:<span className="default-avatar" aria-hidden="true" style={defaultAvatarStyle(a.id)}/>}
    {showPlatform && <AppIcon id={a.platform} size={Math.round(size*.52)}/>}
  </span>
}

type PickerProps = {
  phone: string; value: string; change: (id: string) => void;
  ready: (installed: boolean) => void; disabled?: boolean;
};

// First-run setup keeps its single-package checks. Scan only in Add Account.
export function PlatformPicker({ phone, value, change, ready, disabled, expanded }: PickerProps & { expanded?: boolean }) {
  const [other, setOther] = useState(value.startsWith("app:"));
  const [pkg, setPkg] = useState(other ? value.slice(4) : "");
  const known = platforms.find(p => p.package === pkg.trim());
  const valid = validPackage(pkg.trim());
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

type LoginApp = Pick<PhoneApp, "package" | "name">;

// WeChat has two distinct account types. Keep both and never create a
// duplicate app:<package> identity for a built-in platform.
const catalog = [...platforms, ...Object.entries(socialNames).map(([pkg, name]) =>
  ({ id: "app:" + pkg, name, package: pkg }))];
const catalogPackages = new Set(catalog.map(a => a.package));

function loginChoices(apps: LoginApp[]) {
  const installed = new Set(apps.map(a => a.package));
  const social = catalog.filter(p => installed.has(p.package));
  const others = apps.filter(a => !catalogPackages.has(a.package) && validPackage(a.package))
    .map(a => ({ ...a, id: "app:" + a.package, name: a.name || a.package }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  const presets = catalog.filter(p => !installed.has(p.package));
  return { installed, social, all: [...social, ...others, ...presets] };
}

export function AccountPlatformPicker({ phone, value, change, ready, disabled }: PickerProps) {
  const [apps, setApps] = useState<LoginApp[] | null>();
  const [refresh, setRefresh] = useState(0);
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!phone) return;
    let active = true;
    setApps(undefined);
    // Avoid starting ADB scans for phones skipped while switching quickly.
    const timer = window.setTimeout(async () => {
      try {
        const list = await loop.loginApps(phone);
        if (active) setApps(list);
      } catch {
        if (active) setApps(null);
      }
    }, 100);
    return () => { active = false; clearTimeout(timer); };
  }, [phone, refresh]);
  const { installed, social, all } = useMemo(() => loginChoices(apps ?? []), [apps]);
  if (!phone) return null;
  const selected = all.find(a => a.id === value);
  const term = query.trim().toLowerCase();
  const matches = (a: LoginApp) => (a.name + " " + a.package).toLowerCase().includes(term);
  const results = all.filter(matches);
  const manual = validPackage(query.trim()) && !results.some(a => a.package === query.trim());
  const choose = (id: string) => {
    if (id !== value) { ready(false); change(id); }
    setMore(false);
    setQuery("");
  };
  const status = apps === undefined ? "正在扫描手机应用…" : apps === null ? "扫描失败，请检查手机连接或手动选择平台" :
    more ? "全部应用与平台" : social.length ? "已安装的社媒应用" : "未识别到常用社媒，可从全部应用中选择";
  return <div className="social-picker login-apps">
    <div className="app-action">
      <span role="status">{status}</span>
      <button className="btn sm gh" type="button" disabled={disabled || apps === undefined}
        onClick={() => { ready(false); setRefresh(n => n + 1); }}>重新扫描</button>
      <button className="btn sm" type="button" aria-expanded={more}
        onClick={() => setMore(!more)}>{more ? "收起" : "全部应用与平台"}</button>
    </div>
    {more ? <>
      <input className="tin" type="search" aria-label="搜索应用或输入包名" placeholder="搜索应用名称，或输入安卓包名"
        value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === "Escape") { e.stopPropagation(); setMore(false); setQuery(""); }
        }}/>
      <div className="login-results" role="group" aria-label="全部应用与平台">
        {results.map(a => <button type="button" key={a.id} disabled={disabled} aria-pressed={value === a.id}
          onClick={() => choose(a.id)}>
          <span>{a.name}</span>
          <small>{installed.has(a.package) ? "已安装" : "检查应用"}</small>
        </button>)}
        {manual && <button type="button" disabled={disabled} onClick={() => choose("app:" + query.trim())}>检查应用 {query.trim()}</button>}
        {!results.length && !manual && <small>没有匹配的应用，可输入完整包名检查。</small>}
      </div>
    </> : <div className="app-marks" role="group" aria-label="社媒平台">
      {(social.length ? social : apps === undefined ? [] : platforms).map(a =>
        <button type="button" key={a.id} disabled={disabled} title={a.package} aria-label={a.name}
          aria-pressed={value === a.id} onClick={() => choose(a.id)}>
          {!a.id.startsWith("app:") && <AppIcon id={a.id} size={20}/>}{a.name}
        </button>)}
    </div>}
    {value && <AppSetup key={refresh + ":" + value} phone={phone} platform={value} appName={selected?.name ?? (value.startsWith("app:") ? value.slice(4) : undefined)}
      ready={ready} disabled={disabled}/>}
  </div>;
}

type Phase = "checking" | "missing" | "waiting" | "installing" | "installed" | "opened" | "error";

function AppSetup({ phone, platform, appName, ready, disabled }: {
  phone: string; platform: string; appName?: string; ready: (installed: boolean) => void; disabled?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [error, setError] = useState("");
  const active = useRef(false);
  const name = platform === "channels" || platform === "wechat" ? "微信" : appName || platformName(platform);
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
    <span>{error ? <UserError error={error} /> : message[phase]}</span>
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
