import {useEffect,useState} from "react";
import type {Ctx} from "../LoopApp";
import {browser,type Binding,type Site} from "../browser";
import {platformName} from "../ui/Platform";

type Detection={status:string;identity?:string;displayName?:string};
type Props={
  ctx:Ctx; profile:number;onSaved:()=>void; site:Site; binding?:Binding; enabled:boolean; initial?:string;
  run:(fn:()=>Promise<string|void>)=>void;
};

export function LoginPanel({ctx,site,binding,initial,enabled,run,profile,onSaved}:Props){
  const platform=site.id;
  const name=platformName(platform);
  const accounts=(ctx.today?.accounts??[]).filter(a=>a.platform===platform&&!ctx.browser.data?.bindings.some(b=>b.accountId===a.id));
  const [picked,pick]=useState(initial??"");
  const [alias,setAlias]=useState({identity:"",value:""});
  const [round,retry]=useState(0);
  const [result,setResult]=useState<Detection>({status:"loading"});
  const account=accounts.find(a=>a.id===picked);
  const eligible=!picked||account&&!["paused","bad"].includes(account.status);
  const identity=result.status==="online"?result.identity??"":"";
  const weibo=platform==="weibo";
  const xhs=platform==="xhs";
  const candidate=xhs&&binding?.standalone&&result.status==="mismatch"?result.identity:"";
  const bili=platform==="bilibili";
  const channels=platform==="channels";
  const label=weibo?"微博 UID":xhs?"小红书账号":bili?"B站 UID":channels?"视频号 ID":name+"账号";
  const suggestion=result.displayName||identity;
  const note=alias.identity===identity?alias.value:"";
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
        const v=await browser<Detection>({op:"watch",platform,profile});
        if(!live)return;
        setResult(v);
        if(["online","mismatch","closed","network","needsSpace","challenge"].includes(v.status))return;
        if(Date.now()<end)timer=window.setTimeout(poll,2200);
        else setResult({status:"timeout"});
      }catch(e){if(live)setResult({status:"error",identity:String(e)})}
      finally{reading=false}
    };
    void poll();
    window.addEventListener("focus",poll);
    return ()=>{live=false;window.clearTimeout(timer);window.removeEventListener("focus",poll)};
  },[platform,profile,enabled,round]);

  const hints:Record<string,string>={
    closed:"打开专用浏览器后，LOOP 会自动识别已登录的账号。",
    loading:"正在检查登录状态…",
    expired:"等待官网登录。登录完成后会自动识别账号。",
    network:"连接失败，请检查网络或海外代理。",
    needsSpace:"请在 B 站创作中心点右上角头像，打开自己的空间后切回 LOOP。",
    challenge:"请先在官网完成验证，再切回 LOOP 重新识别。",
    timeout:"已暂停自动识别。完成登录后，请重新识别。",
    error:result.identity||"暂时无法读取页面，请重试。",
    ambiguous:"发现多个账号标识，请只保留当前账号的官网首页，再重新识别。",
    tooManyTabs:"打开的官网标签页过多，请只保留当前账号的首页。",
    unknown:weibo?"请返回微博首页，确认顶部已显示自己的头像。无需查找或填写 UID。"
      :xhs?"请在小红书创作服务平台点击「首页」，等个人账号卡片加载完成。"
      :bili?"请从 B 站创作中心点击右上角头像，等个人空间加载完成。"
      :channels?"请在视频号助手点击「首页」，等账号卡片显示视频号 ID 后切回 LOOP。"
      :"请在官网打开个人菜单，完成可能的验证后重新识别。",
  };
  const handle=note.trim()||suggestion;
  const help=weibo?"LOOP 从顶部头像的主页链接自动读取 UID，无需手动查找。"
    :xhs?"LOOP 从创作服务平台首页的个人卡片读取小红书账号。"
    :bili?"LOOP 从个人空间顶部的本人头像链接读取 UID，无需手填。"
    :channels?"LOOP 从视频号助手首页读取当前账号的昵称和视频号 ID。"
    :"只读取官网显示的当前账号标识，用于防止串号。不会读取密码。";
  const save=()=>run(async()=>{
    if(!identity||!eligible)return;
    try{
      if(picked)await browser({op:"bind",platform,profile,account:picked,identity});
      else await browser({op:"add",platform,profile,handle,identity});
      onSaved();
      return name+" · "+(account?.handle??handle)+(picked?" 已关联":" 已添加");
    }catch(e){refresh();throw e}
  });

  return <div className="web-login">
    {!binding&&accounts.length>0&&<label>浏览器和手机登录的是同一个账号吗？
      <select aria-label={name+"手机账号"} value={picked} onChange={e=>pick(e.target.value)}>
        <option value="">不同账号 · 独立添加浏览器账号</option>
        {accounts.map(a=><option key={a.id} value={a.id} disabled={["paused","bad"].includes(a.status)}>
          同一账号 · 关联 {a.handle} · {ctx.phones.find(p=>p.id===a.phoneId)?.name}{["paused","bad"].includes(a.status)?" · 暂不可用":""}
        </option>)}
      </select>
    </label>}
    {candidate&&binding?<div className="web-readout" role="status">
      <div>已保存的小红书号　{binding.identity}</div>
      <strong>官网当前小红书号　{candidate}</strong>
      {result.displayName&&<div>官网昵称　{result.displayName}</div>}
      <p>确认是同一账号后再更新，已有采集记录和检查设置会保留。若是另一个账号，请从「登录账号」选择「添加其他账号」。</p>
    </div>:<div className="web-readout" role="status" data-ready={!!identity}>
      <strong>{!enabled?"请安装 Chrome 或 Edge":identity?"已识别"+(result.displayName?" · "+result.displayName:"")+" · "+label+" "+identity:hints[result.status]??"请核对官网登录账号"}</strong>
      <p>{identity?binding?"已与保存的身份核对。":picked?"请核对网页身份与所选手机账号一致，再确认关联。":"确认添加后，账号会出现在「账号」和「浏览器」中。":help}</p>
    </div>}
    {candidate&&binding&&<button className="btn pri" disabled={!enabled} onClick={()=>run(async()=>{
      try{
        await browser({op:"correctXhsIdentity",id:binding.id,previous:binding.identity,identity:candidate});
        onSaved();
        return "小红书号已更新为 "+candidate+"，登录已核验";
      }catch(e){refresh();throw e}
    })}>确认是同一账号，更新小红书号</button>}
    <div className="web-actions">
      {!identity&&<button className={candidate?"btn":"btn pri"} disabled={!enabled||result.status==="loading"} onClick={()=>run(async()=>{await browser({op:"open",platform,profile});refresh()})}>
        {result.status==="closed"?"打开"+name+"登录":"切回"+name+"官网"}
      </button>}
      <button className="btn" disabled={!enabled} onClick={refresh}>重新识别账号</button>
    </div>
    {!binding&&<>
      {!picked&&identity&&<label>账号备注（可选）<input maxLength={60} value={note} placeholder={suggestion} onChange={e=>setAlias({identity,value:e.target.value})}/></label>}
      {picked&&!eligible&&<p role="alert">所选手机账号暂不可用，请选择其他账号。</p>}
      <button className="btn pri" disabled={!identity||!eligible||!enabled} onClick={save}>
        {picked?"身份一致，关联":"确认添加浏览器账号"}
      </button>
    </>}
  </div>
}
