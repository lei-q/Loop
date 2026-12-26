import {useState} from "react";
import {Browsers} from "./Browsers";
import {BrowserMetrics} from "./BrowserMetrics";
import type { Ctx } from "../LoopApp";
import type { AccountView } from "../api";
import { bindingStatus, type BrowserState } from "../browser";
import { platformName } from "../ui/Platform";
import "./browsers.css";

type Props = {targetId?:string;ctx:Ctx; web?:BrowserState; platform:string; account?:AccountView};

export function BrowserAccount({ctx,web,platform,account,targetId}:Props) {
  const [open,setOpen]=useState(false);
  const site=web?.sites.find(s=>s.id===platform);
  if(!web||!site)return null;
  const members=web.bindings.filter(b=>b.platform===platform);
  const id=account?.id??targetId;
  const binding=id?members.find(b=>b.accountId===id):members[0];
  const target=binding?.accountId??account?.id;
  const existing=!binding&&account?members.find(b=>b.standalone):undefined;

  const name=platformName(platform);
  const region=site.global?"海外":"国内";
  const note=!id && members.length>1 ? members.length+" 个账号 · "+members.map(b=>b.handle).join("、") : binding
    ? [account?null:binding.standalone?"独立账号 "+binding.handle:"关联手机账号 "+binding.handle,binding.identity,bindingStatus(binding),
       binding.checkedAt?new Date(binding.checkedAt).toLocaleString():null].filter(Boolean).join(" · ")
    : members.length?"当前账号未关联，可独立登录或关联同一账号"
    : site.global&&!web.proxy?"需要配置海外代理":"未关联 · 可辅助发帖和读取创作者数据";
  const shown=id?(binding?[binding]:[]):members;
  return <div className="browser-account" aria-label={name+"浏览器关联"}>
    <strong>{region}浏览器</strong>
    <span className={binding?.alert?"warn":"dim"}>{note}</span>
    <button className="btn sm" onClick={()=>setOpen(true)}>
      {binding?"管理浏览器":account?"关联浏览器":"添加浏览器账号"}
    </button>
    {existing&&<button className="btn sm" onClick={()=>ctx.go({page:"browser",focus:platform,accountId:existing.id})}>核对已有浏览器账号</button>}
    {shown.map(b=><BrowserMetrics key={b.id} binding={b} showName={!id && members.length>1}/>)}
    {open && <Browsers ctx={ctx} tick={0} focus={platform} accountId={target} onDismiss={()=>setOpen(false)}/> }
  </div>
}
