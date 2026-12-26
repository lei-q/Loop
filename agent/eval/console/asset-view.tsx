import {useState,useEffect} from "react";
import type {Store,Asset,Revision} from "./domain";
import {checkChange,localHead} from "./asset-review";

type Props={manage?:(key:string)=>void;s:Store;demo:boolean;save:(action:unknown,message:string)=>Promise<boolean>};
export function Assets({s,demo,save,manage}:Props){
  const [list,set]=useState<Asset[]>([]);
  const [error,fail]=useState("");
  const [q,search]=useState("");
  const [kind,filter]=useState("系统提示词");
  const [id,select]=useState("");
  useEffect(()=>{
    let active=true;
    fetch("/api",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({space:demo?"demo":"local",assets:true})})
      .then(r=>{if(!r.ok)throw Error();return r.json()}).then(x=>{if(active)set(x)}).catch(()=>{if(active)fail("读取内置版本失败")});
    return ()=>{active=false};
  },[demo]);
  const rows=list.filter(x=>x.kind===kind&&x.id.toLowerCase().includes(q.toLowerCase().trim()));
  const asset=rows.find(x=>x.id===id)??rows[0];
  const head=asset&&localHead(s,asset);
  return <>
    <div className="filters">{["系统提示词","Skill","平台知识"].map(t=><button key={t} aria-pressed={kind===t} onClick={()=>{filter(t);search("")}}>{t}</button>)}<small>系统提示词可在此保存候选。内置技能统一在能力全景管理。</small></div>
    {kind!=="系统提示词"&&asset&&<div className="filters"><button onClick={()=>manage?.(asset.id.split("/").slice(0,2).join("/").replace(/\.md$/,""))}>在技能管理中打开 →</button><small>新技能、来源更新与发布统一在技能管理处理。这里保留旧版记录。</small></div>}
    <div className="layout versions"><aside>
      <div className="search"><input aria-label="查找组件" placeholder="查找组件" value={q} onChange={e=>search(e.target.value)}/></div>
      <div className="scroll">{rows.map(a=><button className="item" key={a.id} aria-pressed={a===asset} onClick={()=>select(a.id)}>
        <p>{a.id}</p><small>{localHead(s,a)===a?"仓库基线":"本地候选"} · {localHead(s,a).rev}</small>
      </button>)}</div></aside>
      {asset&&head?<Editor key={asset.id+":"+head.rev} {...{s,save,demo,asset,head}}/>:<section>{error||(!list.length?"正在读取…":"没有匹配的组件")}</section>}
    </div>
  </>;
}
function download(v:Revision) {
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([JSON.stringify(v,null,2)],{type:"application/json"}));
  a.download="loop-candidate-"+v.no+".json";
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function Editor({s,save,demo,asset,head}:Props&{asset:Asset;head:Asset}){
  const archive=!demo&&asset.kind!=="系统提示词";
  const [author,setAuthor]=useState(demo?"示例审核员":localStorage.getItem("reviewer")||"");
  const [body,edit]=useState(head.body);
  const [reason,why]=useState("");
  const [checks,review]=useState("");
  const [rollback,choose]=useState<number>();
  const history=(s.assets??[]).filter(x=>x.id===asset.id).reverse();
  const changed=body!==head.body;
  const problems=checkChange(head.body,body);
  const publish=async(no:number)=>{
    const release=prompt("登记已在外部发布的版本号，如 v0.2.33。此处只记录，不执行发布。");
    if(release)await save({type:"release",no,release,author},"已记录发布版本");
  };
  return <section>
    <small>仓库基线 {asset.rev}　·　当前 {head.rev}</small>
    <h2>{asset.id}</h2>
    <label>{archive?"旧版内容（只读）":rollback?"回滚预览":"候选正文"}<textarea rows={10} readOnly={archive||!!rollback} value={body} onChange={e=>edit(e.target.value)}/></label>
    {changed&&<details><summary>查看修改前的内容</summary><p>{head.body}</p></details>}
    <div className="fields"><label>审核人<input value={author} onChange={e=>setAuthor(e.target.value)}/></label>
    {!archive&&<label>改动依据<input placeholder="说明现象与范围，不填私人信息" value={reason} onChange={e=>why(e.target.value)}/></label>}</div>
    {!archive&&<><label>独立验证记录<input placeholder="记录复现用例、对照结果及回归结论" value={checks} onChange={e=>review(e.target.value)}/></label>
    <div className="row bottom"><small>{!changed?"保存不会修改仓库或客户端。":problems.join("，")||"结构检查通过。实际效果需独立验证。"}</small>
      {rollback&&<button onClick={()=>{choose(undefined);edit(head.body)}}>取消回滚</button>}
      <button className="primary" disabled={!!problems.length||!author.trim()||!reason.trim()||!checks.trim()} onClick={()=>save({
        type:"asset",id:asset.id,parent:head.rev,body,reason,author,checks,rollback
      },"已保存本地候选，未发布")}>{rollback?"确认本地回滚":"审核并保存候选"}</button></div></>}
    <h3>版本记录</h3>
    {!history.length&&<small>尚无本地修订。</small>}
    {history.map(v=><details key={v.no}>
      <summary>V{v.no} · {v.reason}　{v.author} · {new Date(v.at).toLocaleDateString()}</summary>
      <p>验证记录　{v.checks}</p>
      <div className="diff"><p>{v.before}</p><p>{v.body}</p></div>
      <div className="row actions"><button onClick={()=>download(v)}>导出候选</button>
        {!archive&&<button disabled={v.base!==asset.rev||v.before===head.body} onClick={()=>{choose(v.no);edit(v.before);why("回滚到 V"+v.no+" 之前");review("")}}>回到修改前</button>}
        <button disabled={!author.trim()} onClick={()=>publish(v.no)}>记录已发布版本</button>
      </div>
      {v.base!==asset.rev&&<small>仓库基线已变，需重新对照，旧记录只供查阅。</small>}
      {s.releases?.filter(r=>r.no===v.no).map(r=><p key={r.release}>已登记 {r.release} · {r.author} · {new Date(r.at).toLocaleString()}</p>)}
    </details>)}
  </section>;
}
