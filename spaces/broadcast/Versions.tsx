import { useEffect, useRef, useState } from "react";
import type { SpaceAccount, SpaceProps } from "../sdk";
import { adaptDraft, type Draft } from "./adapt";
import type { GroupState } from "./storage";

type Rewrite = NonNullable<NonNullable<SpaceProps["adapt"]>["rewrite"]>;
type Result = Awaited<ReturnType<Rewrite>>;
type Proposal = { result?:Result; error?:string; pending?:boolean };

export function stale(state: GroupState, id:string) {
  return !!state.customized[id] && (!state.basedOn?.[id] || state.basedOn[id] !== state.distributionId);
}

function fields(d:Draft) {
  return {
    标题:d.title, 正文:d.body, 话题:d.tags,
    素材:d.files.map(f=>(f=== (d.cover || d.files[0]) ? "封面 · " : "") + f.split(/[\\/]/).pop()).join("\n"),
  };
}

// Highlight the changed span without matching Chinese text on whitespace or splitting emoji.
function highlight(value:string, other:string) {
  if (!value) return "未填写";
  const a=Array.from(value), b=Array.from(other);
  let i=0, j=0;
  while(i<a.length && a[i]===b[i]) i++;
  while(j<a.length-i && j<b.length-i && a[a.length-1-j]===b[b.length-1-j]) j++;
  return <>{a.slice(0,i).join("")}<mark>{a.slice(i,a.length-j).join("")}</mark>{a.slice(a.length-j).join("")}</>;
}

export function Differences({before,after,labels}:{before:Draft;after:Draft;labels:[string,string]}) {
  const a=fields(before),b=fields(after);
  const changes=(Object.keys(a) as (keyof typeof a)[]).filter(k=>a[k]!==b[k] ||
    (k==="素材" && JSON.stringify(before.files)!==JSON.stringify(after.files)));
  if(!changes.length)return <p className="bc-muted">两个版本相同</p>;
  return <div className="bc-diff">
    <strong>{labels[0]}</strong><strong>{labels[1]}</strong>
    {changes.map(k=><div className="bc-diff-row" key={k}>
      <small>{k}</small>
      <div title={k==="素材"?before.files.join("\n"):undefined}>{highlight(a[k],b[k])}</div>
      <div title={k==="素材"?after.files.join("\n"):undefined}>{highlight(b[k],a[k])}</div>
    </div>)}
  </div>;
}

export function Versions({state,targets,rewrite,change,undo,close}:{
  state:GroupState; targets:SpaceAccount[]; rewrite?:Rewrite;
  change:(id:string,d:Draft,custom:boolean,remember:boolean)=>void;
  undo:(id:string)=>void; close:()=>void;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const run=useRef(0);
  const [proposals,set]=useState<Record<string,Proposal>>({});
  const [applied,mark]=useState<Record<string,boolean>>({});
  const [busy,working]=useState(false);
  const platforms=[...new Set(targets.map(a=>a.platform))];
  useEffect(()=>{
    dialog.current?.showModal();
    return ()=>{run.current++};
  },[]);
  const generate=async (list:string[])=>{
    if(!rewrite || busy)return;
    const ticket=++run.current;
    working(true);
    const {title,body,tags}=state.source;
    for (const platform of list) {
      if(ticket!==run.current) return;
      set(prev=>({...prev,[platform]:{pending:true}}));
      try {
        const result=await rewrite({title,body,tags,platform});
        if(!result.body?.trim()) throw Error("未收到正文");
        if(ticket===run.current)set(prev=>({...prev,[platform]:{result}}));
      } catch(error) {
        if(ticket===run.current)set(prev=>({...prev,[platform]:{error:String(error)}}));
      }
    }
    if(ticket===run.current)working(false);
  };
  const dismiss=()=>dialog.current?.close();
  return <dialog className="bc-dialog bc-versions" ref={dialog} onClose={close} aria-labelledby="bc-version-title">
    <div className="bc-dialog-top">
      <h2 id="bc-version-title">{rewrite?"AI 适配各平台":"核对独立版本"}</h2>
      <button className="btn sm" onClick={dismiss}>关闭</button>
    </div>
    <div className="bc-dialog-body">
      {rewrite && <p className="bc-muted">仅将原稿文字和平台名称交给写文案模型。每个平台生成一版，逐账号采用，保留该账号的素材和话题。</p>}
      <p className="bc-caution">请先核对时间、价格、地点和联系方式。</p>
      {targets.map(a=>{
        const id=a.id, current=state.drafts[id];
        const entry=proposals[a.platform];
        const proposal=entry?.result;
        const suggested=proposal ? {...adaptDraft({...current,title:proposal.title,body:proposal.body},a.platform),tags:current.tags} : undefined;
        const source=adaptDraft(state.source,a.platform);
        return <section key={id} className="bc-variant">
          <div className="bc-tools"><b>{a.platformName} · {a.handle}</b>
            {stale(state,id) && <span className="bc-caution">原稿已更新</span>}
            {applied[id] && <span role="status">已采用</span>}
          </div>
          {rewrite ? <>
            {entry?.pending && <p role="status">正在改写…</p>}
            {entry?.error && <div role="alert">{entry.error} <button className="btn sm" disabled={busy} onClick={()=>void generate([a.platform])}>重新生成</button></div>}
            {suggested && !applied[id] && <>
              <Differences before={current} after={suggested} labels={["当前版本","AI 建议"]}/>
              <small>{proposal?.reason}</small>
              <button className="btn sm primary" onClick={()=>{change(id,suggested,true,true);mark(prev=>({...prev,[id]:true}))}}>采用此版本</button>
            </>}
            {applied[id] && <button className="btn sm" onClick={()=>{undo(id);mark(prev=>({...prev,[id]:false}))}}>撤销采用</button>}
          </> : <>
            <Differences before={current} after={source} labels={["独立版本","最新原稿适配"]}/>
            <div className="bc-tools">
              <button className="btn sm" onClick={()=>{change(id,source,false,true);dismiss()}}>同步原稿</button>
              <button className="btn sm primary" onClick={()=>{change(id,current,true,false);dismiss()}}>保留独立版本</button>
            </div>
          </>}
        </section>
      })}
    </div>
    {rewrite && <div className="bc-dialog-foot"><span>{platforms.length} 个平台 · {targets.length} 个账号</span>
      <button className="btn primary" disabled={busy || Object.values(applied).some(Boolean)} onClick={()=>void generate(platforms)}>
        {busy?"生成中…":Object.keys(proposals).length?"重新生成全部":"生成建议"}
      </button></div>}
  </dialog>;
}
