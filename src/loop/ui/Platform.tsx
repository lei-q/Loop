import { useState, useSyncExternalStore } from "react";
import { loop, type PhoneApp } from "../api";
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

export function PlatformPicker({ phone, value, change }: { phone: string; value: string; change: (id: string) => void }) {
  const [apps, setApps] = useState<PhoneApp[]>([]);
  const [note, setNote] = useState("");
  const other = !value || value.startsWith("app:");
  const load = async () => {
    setNote("正在读取手机应用…");
    try {
      const list = (await loop.phoneApps(phone)).filter(a => !platforms.some(p => p.package === a.package));
      setApps(list);
      setNote(list.length ? "" : "未找到其他应用，请检查手机连接和安装状态");
    } catch (e) { setNote(String(e)); }
  };
  return <div className="social-picker">
    <div className="app-marks" role="group" aria-label="社媒平台">
      {platforms.map(p=><button key={p.id} type="button" title={p.name} aria-pressed={p.id===value} onClick={()=>change(p.id)}><AppIcon id={p.id} size={28}/></button>)}
      <button type="button" disabled={!phone} aria-pressed={other} onClick={()=>{change("");void load()}}>其他</button>
    </div>
    {other && <><select className="tin" aria-label="手机应用" value={value} onChange={e => change(e.target.value)}>
      <option value="">选择已安装的社媒应用</option>
      {apps.map(a => <option key={a.package} value={`app:${a.package}`}>{a.name} · {a.package}</option>)}
    </select><button className="btn sm" onClick={load}>刷新</button>{note && <small>{note}</small>}</>}
  </div>;
}
