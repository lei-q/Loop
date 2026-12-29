import { useState } from "react";
import { useViewState } from "../../../spaces/sdk";
import type { Ctx } from "../LoopApp";
import { loop, type Content, type DraftView, type AccountDetail } from "../api";
import { CycleCard, desktop } from "../ui/CycleCard";
import { AskRow, DraftRow } from "./Today";

export function reviews(ctx:Ctx,id?:string){
  return ctx.today?.drafts.filter(d=>d.kind==="caption"&&d.accountId===id)??[];
}

// Legacy contents have no revision field. Compare the entire source before copying.
export function CopyDraft({ctx,c,d}:{ctx:Ctx;c?:Content;d?:DraftView}){
  const [busy,setBusy]=useState(false);
  const [missing,setMissing]=useState<string[]>([]);
  const copy=async()=>{
    setBusy(true);
    try{
      const accountId=(c||d)!.accountId;
      const files=c?.media??[];
      const readable=await Promise.all(files.map(path=>loop.localMediaPreview(path).then(Boolean,()=>false)));
      const unavailable=files.filter((_,i)=>!readable[i]);
      if(unavailable.length && JSON.stringify(unavailable)!==JSON.stringify(missing)){
        setMissing(unavailable);return;
      }
      const original=c&&(await loop.account(accountId)).contents.find(v=>v.id===c.id);
      const draft=d&&(await loop.today()).drafts.find(v=>v.id===d.id);
      if(JSON.stringify(original)!==JSON.stringify(c)||JSON.stringify(draft)!==JSON.stringify(d)) {
        ctx.refresh();throw Error("来源已变化或移除，请核对最新稿件");
      }
      ctx.go({page:"space",id:"broadcast",chatDraft:{
        id:crypto.randomUUID(),accountId,contentId:c?.id,title:c?.title??"",
        body:d?.text||c?.body||c?.brief||"",files:files.filter((_,i)=>readable[i])
      }});
    }catch(e){ctx.toast(String(e),true)}finally{setBusy(false)}
  };
  return <div>
    {missing.length>0&&<p role="alert">无法读取 {missing.join("、")}。可先复制可用部分，在分发页补选素材。</p>}
    <button className="btn sm" disabled={busy} onClick={copy}>{busy?"核对中…":missing.length?"复制可用部分并补选素材":c?.media?.length?"用原素材重新起草":"新建原稿"}</button>
  </div>;
}

export function AccountInbox({ctx,detail,content=false}:{ctx:Ctx;detail:AccountDetail;content?:boolean}){
  const id=detail.account!.id;
  const [open,toggle]=useViewState("inbox."+id,ctx.nav.focus==="account-inbox");
  const asks=content?[]:ctx.today?.asks.filter(a=>a.accountId===id)??[];
  const drafts=content?reviews(ctx,id):ctx.today?.drafts.filter(d=>d.accountId===id)??[];
  const count=asks.length+drafts.length;
  const focused=ctx.nav.focus;
  const actions={...desktop(ctx),grouped:true,expanded:content};
  const card=(key:string)=>{
    const work=ctx.today?.cycle?.work.find(w=>w.accountId===id&&(w.id===key||w.draftId===key));
    return work?<CycleCard w={work} actions={actions}/>:null;
  };
  if(!content&&!open&&!count)return <span className="dim">暂无待处理事项</span>;
  return <>
    {!content&&<button className="plain callout" aria-expanded={open} onClick={()=>toggle(!open)}>{count} 件事待处理 · {open?"收起":"展开"}</button>}
    {content&&focused?.startsWith("draft-")&&!drafts.some(d=>"draft-"+d.id===focused)&&<p role="status">这份稿件已处理或移除。</p>}
    {(content?count>0:open)&&<section id={content?undefined:"account-inbox"} tabIndex={-1} className="card inbox account-work reply-flow account-review">
      <div className="work-head"><b>{content?"待审核":"本账号待办"} · {count}</b>
        {!content&&<button className="plain" onClick={()=>ctx.go({page:"today",focus:"todo-"+id})}>查看全部账号待办</button>}</div>
      {asks.map(a=><div key={a.id} data-row={a.id} tabIndex={-1}>{card(a.id)??<AskRow ctx={ctx} ask={a}/>}</div>)}
      {drafts.map(d=>{
        const c=detail.contents.find(c=>c.id===d.context?.content_id&&c.accountId===id&&c.status==="draft");
        return <div key={d.id} data-row={d.id} id={"draft-"+d.id} tabIndex={-1}>{card(d.id)??(content?
          <article className="inbox-item"><b>{c?.title||"待核对文案"}</b><p>{d.text}</p>
            <small>{c?"旧稿没有关联工作单，可复制后重新检查和授权。":"未找到可用的来源，请核对文案并重新选择素材。"}复制不会处理原待办。</small>
            <CopyDraft ctx={ctx} c={c} d={d}/>
            <button className="plain" onClick={()=>ctx.openChat({key:"draft:"+d.id,title:"核对原稿",accountId:id,evidence:d.text})}>讨论这份文案</button>
          </article>:<DraftRow ctx={ctx} d={d}/>)}</div>;
      })}
      {!count&&<p role="status">这个账号暂时没有待办了</p>}
    </section>}
  </>;
}
