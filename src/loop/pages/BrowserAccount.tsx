import {useState} from "react";
import {Browsers} from "./Browsers";
import type { Ctx } from "../LoopApp";
import type { AccountView } from "../api";
import { bindingStatus, type BrowserState } from "../browser";
import { platformName } from "../ui/Platform";
import "./browsers.css";

type Props = {ctx:Ctx; web?:BrowserState; platform:string; account?:AccountView};

export function BrowserAccount({ctx,web,platform,account}:Props) {
  const [open,setOpen]=useState(false);
  const site=web?.sites.find(s=>s.id===platform);
  if(!web||!site)return null;
  const binding=web.bindings.find(b=>b.platform===platform);
  const other=binding && account && binding.accountId!==account.id;
  const target=binding?.accountId??account?.id;
  const members=ctx.today?.accounts.filter(a=>a.platform===platform)??[];
  const name=platformName(platform);
  const region=site.global?"海外":"国内";
  const note=binding
    ? other ? (binding.standalone?"浏览器独立账号 "+binding.handle+"，未与此手机关联":"此平台已关联 "+binding.handle+"，每个平台限一个账号")
    : [account?null:binding.standalone?"独立账号 "+binding.handle:"关联手机账号 "+binding.handle,binding.identity,bindingStatus(binding),
       binding.checkedAt?new Date(binding.checkedAt).toLocaleString():null].filter(Boolean).join(" · ")
    : !members.length?"可直接登录并添加浏览器账号"
    : site.global&&!web.proxy?"需要配置海外代理":"未关联 · 可辅助发帖和读取创作者数据";
  return <div className="browser-account" aria-label={name+"浏览器关联"}>
    <strong>{region}浏览器</strong>
    <span className={binding?.alert&&!other?"warn":"dim"}>{note}</span>
    <button className="btn sm" onClick={()=>setOpen(true)}>
      {binding?"管理浏览器":account?"关联浏览器":"添加浏览器账号"}
    </button>
    {open && <Browsers ctx={ctx} tick={0} focus={platform} accountId={target} onDismiss={()=>setOpen(false)}/> }
  </div>
}
