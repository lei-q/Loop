import {useEffect,useState} from "react";
import type {Ctx} from "../LoopApp";
import {browser,type Binding,type Site} from "../browser";
import {platformName} from "../ui/Platform";

type Detection={status:string;identity?:string};
type Props={
  ctx:Ctx; site:Site; binding?:Binding; enabled:boolean; initial?:string;
  run:(fn:()=>Promise<string|void>)=>void;
};

export function LoginPanel({ctx,site,binding,initial,enabled,run}:Props){
  const platform=site.id;
  const name=platformName(platform);
  const accounts=(ctx.today?.accounts??[]).filter(a=>a.platform===platform);
  const [picked,pick]=useState(initial??"");
  const [alias,setAlias]=useState("");
  const [round,retry]=useState(0);
  const [result,setResult]=useState<Detection>({status:"loading"});
  const account=accounts.find(a=>a.id===picked);
  const eligible=!picked||account&&!["paused","bad"].includes(account.status);
  const identity=result.status==="online"?result.identity:"";
  const weibo=platform==="weibo";
  const refresh=()=>{setResult({status:"loading"});retry(n=>n+1)};

  useEffect(()=>{
    if(!enabled)return;
    let live=true, reading=false;
    let timer:number|undefined;
    const end=Date.now()+5*60_000;
    const poll=async()=>{
      if(!live||reading)return;
      window.clearTimeout(timer);
      reading=true;
      try{
        const v=await browser<Detection>({op:"watch",platform});
        if(!live)return;
        setResult(v);
        if(v.status==="online"||v.status==="closed"||v.status==="network")return;
        if(Date.now()<end)timer=window.setTimeout(poll,2200);
        else setResult({status:"timeout"});
      }catch(e){if(live)setResult({status:"error",identity:String(e)})}
      finally{reading=false}
    };
    void poll();
    window.addEventListener("focus",poll);
    return ()=>{live=false;window.clearTimeout(timer);window.removeEventListener("focus",poll)};
  },[platform,enabled,round]);

  const hints:Record<string,string>={
    closed:"请先打开官网。如果已经登录，请使用 LOOP 打开的专用浏览器。",
    loading:"正在检查登录状态…",
    expired:"等待官网登录。登录完成后会自动识别账号。",
    network:"连接失败，请检查网络或海外代理。",
    timeout:"已暂停自动识别。完成登录后，请重新识别。",
    error:result.identity||"暂时无法读取页面，请重试。",
    unknown:weibo?"暂未识别 UID。请在原标签页点微博头像进入「我的主页」，确保能看到「编辑资料」。":"暂未找到唯一账号标识。请在原标签页打开个人菜单，完成可能的验证。",
  };
  const handle=alias.trim()||identity||"";
  const save=()=>run(async()=>{
    if(!identity||!eligible)return;
    try{
      if(picked)await browser({op:"bind",platform,account:picked,identity});
      else await browser({op:"add",platform,handle,identity});
      return name+" · "+(account?.handle??handle)+(picked?" 已关联":" 已添加");
    }catch(e){refresh();throw e}
  });

  return <div className="web-login">
    {!binding&&accounts.length>0&&<label>添加到
      <select aria-label={name+"手机账号"} value={picked} onChange={e=>pick(e.target.value)}>
        <option value="">独立浏览器账号 · 无需手机</option>
        {accounts.map(a=><option key={a.id} value={a.id} disabled={["paused","bad"].includes(a.status)}>
          关联 {a.handle} · {ctx.phones.find(p=>p.id===a.phoneId)?.name}{["paused","bad"].includes(a.status)?" · 暂不可用":""}
        </option>)}
      </select>
    </label>}
    <div className="web-readout" role="status" data-ready={!!identity}>
      <strong>{!enabled?"请安装 Chrome 或 Edge":identity?"已识别"+name+(weibo?" UID":"账号")+" · "+identity:hints[result.status]??"请核对官网登录账号"}</strong>
      <p>{identity?binding?"已与保存的身份核对。":picked?"请核对网页身份与所选手机账号一致，再确认关联。":"确认后可用于浏览器发帖和数据采集。":"只读取官网显示的当前账号标识，用于防止串号。不会读取密码。"}</p>
    </div>
    <div className="web-actions">
      <button className={"btn "+(identity?"":"pri")} disabled={!enabled} onClick={()=>run(async()=>{await browser({op:"open",platform});refresh()})}>
        {result.status==="closed"?"打开"+name+"登录":"查看官网"}
      </button>
      <button className="btn" disabled={!enabled} onClick={refresh}>重新识别账号</button>
    </div>
    {!binding&&<>
      {!picked&&identity&&<label>账号备注（可选）<input maxLength={60} value={alias} placeholder={identity} onChange={e=>setAlias(e.target.value)}/></label>}
      {picked&&!eligible&&<p role="alert">所选手机账号暂不可用，请选择其他账号。</p>}
      <button className="btn pri" disabled={!identity||!eligible||!enabled} onClick={save}>
        {picked?"身份一致，关联":"确认添加浏览器账号"}
      </button>
    </>}
  </div>
}
