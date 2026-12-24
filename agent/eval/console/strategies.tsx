import {useState} from "react";
import {titles,type Sample,type Store,type Route} from "./domain";
import {assessments,policy,classes,states,scoped,globalScope,today,status,sameScope,topic,type Life} from "./life";
type Props={s:Store;demo:boolean;target:number;go:(tab:number,id?:number)=>void;save:(action:unknown,message:string)=>Promise<boolean>};
function span(p:Life){
  return [p.platform||"不限平台",p.segment||"全部账号",p.stage||"全部阶段",p.from||"起点不限",p.until?"至 "+p.until+" 前":"长期"].join(" · ");
}
function text(x:Sample){
  return [x.expected==="manual"?"":titles[x.expected],x.answer||x.reason].filter(Boolean).join(" · ");
}
export function Strategies(props:Props){
  const {s,target}=props,view=assessments(s);
  const [selected,select]=useState(target),[filter,set]=useState("全部"),[q,search]=useState("");
  const groups=["全部","待裁决","生效中","未生效","历史与特例"];
  const items=view.accepted.sort((a,b)=>Number(view.conflicts.has(b.id))-Number(view.conflicts.has(a.id))||b.id-a.id);
  const matches=(x:Sample,k:string)=>k==="全部"||(k==="历史与特例"?!["conflict","future","active"].includes(view.state(x)):states[view.state(x)]===k);
  const rows=items.filter(x=>matches(x,filter)&&["#"+x.id,x.question,policy(x).topic,x.answer,policy(x).stage,policy(x).segment].join(" ").includes(q.trim()));
  const x=rows.find(x=>x.id===selected)??rows[0];
  function open(id:number){select(id);set("全部");search("")}
  return <>
    {view.skipped.length>0&&<p className="why">R{view.skipped.join("、R")} 的依据或前置版本已变化，当前经验已跳过这些改动。历史快照保留。</p>}
    {view.conflicts.size>0&&<p className="why">{view.conflicts.size} 条标注范围重叠且结论不同。相关样本暂不参与评测。{view.blocked.length>0&&"暂停通用入口版本保存和导出。"}{view.blockedTraining.length>0&&"暂停受影响的训练或验证集导出。"}</p>}
    <div className="filters">{groups.map(k=><button key={k} aria-pressed={filter===k} onClick={()=>{set(k);select(0)}}>{k}<b>{items.filter(x=>matches(x,k)).length}</b></button>)}</div>
    <div className="layout"><aside>
      <div className="search"><input aria-label="搜索策略" placeholder="搜索问题、策略或编号" value={q} onChange={e=>search(e.target.value)}/></div>
      <div className="scroll">{rows.map(y=><button className="item" key={y.id} aria-pressed={y===x} onClick={()=>select(y.id)}>
        <div><code>#{y.id}</code><span>{classes[policy(y).kind]}</span><em className={view.state(y)==="conflict"?"warn":view.state(y)==="active"?"mint":""}>{states[view.state(y)]}</em></div>
        <p>{y.question}</p><small>{policy(y).topic||text(y).slice(0,46)}</small></button>)}</div>
    </aside>
    {x?<Editor {...props} key={x.id+"-"+x.revision} x={x} view={view} open={open}/>:<section className="empty">{items.length?"没有匹配的策略":"审核一条问答后，就能设置适用范围和有效期。"}<button onClick={()=>props.go(0)}>去审核回答</button></section>}</div>
  </>;
}
function Editor({s,demo,x,view,save,go,open}:Props&{x:Sample;view:ReturnType<typeof assessments>;open:(id:number)=>void}){
  const start=policy(x);
  const [p,edit]=useState(start),[replace,choose]=useState<number[]>([]),[why,reason]=useState("");
  const [author,who]=useState(demo?"示例审核员":localStorage.getItem("reviewer")||"本机审核员");
  const [fork,mode]=useState(false),[answer,write]=useState(""),[expected,route]=useState(x.expected);
  const overlaps=view.conflicts.get(x.id)??[];
  const candidates=view.active.filter(y=>x!==y&&sameScope(p,policy(y))&&(topic({...x,life:p})===topic(y)||overlaps.includes(y)));
  const linked=s.rounds.filter(r=>r.references.includes(x.id)).map(r=>"R"+r.no);
  function patch(change:Partial<Life>){
    const next={...p,...change};
    if(scoped(next)||next.state!=="active"||change.from!==undefined||change.until!==undefined)next.training=false;
    if(!sameScope(p,next)||change.topic!==undefined||change.state!==undefined)choose([]);
    edit(next);
  }
  async function submit(){
    const common={id:x.id,revision:x.revision,why,author};
    const action=fork?{type:"successor",...common,answer,expected,from:p.from,until:p.until}:{type:"life",...common,life:p,replace};
    if(await save(action,"已更新本地策略，未发布到客户端"))open(fork?s.next:x.id);
  }
  return <section>
    <div className="row"><span className="tag">{states[view.state(x)]}</span><code>#{x.id}</code><button className="link" onClick={()=>go(0,x.id)}>查看标注</button></div>
    <h2>{x.question}</h2><p>{text(x)}</p><small>{span(start)}</small>
    {!!linked.length&&<p className="subtle">关联版本　{linked.join("、")} · 范围变更可能使关联改动退出当前版本。</p>}
    {start.replaces.map(id=><button key={id} className="link" disabled={!s.samples.some(y=>y.id===id)} onClick={()=>open(id)}>查看前一条策略 #{id}</button>)}
    {overlaps.length>0&&<div className="why">以下结论与当前经验可能冲突。平台变化可替代旧条目，阶段不同请分别填写适用阶段。特例或误判可调整状态。
      {overlaps.map(y=><button key={y.id} className="ref" onClick={()=>open(y.id)}>#{y.id}　{text(y)}</button>)}</div>}
    <div className="filters">{["范围与状态","改用新策略"].map((k,i)=><button key={k} disabled={!!i&&status(start)!=="active"} aria-pressed={fork===!!i}
      onClick={()=>{mode(!!i);edit(i?{...start,from:today(),until:""}:start);choose([]);reason("")}}>{k}</button>)}</div>
    {fork?<><small>原策略保留可查。新策略从生效日接替原策略，到期后不自动恢复旧策略。修订副本不继承训练授权。</small>
      <label>新判断<select value={expected} onChange={e=>route(e.target.value as Route)}>{Object.entries(titles).map(([k,t])=><option key={k} value={k}>{t}</option>)}</select></label>
      <label>新的处理方式<textarea rows={2} value={answer} onChange={e=>write(e.target.value)} placeholder="说明以后应该怎么做"/></label></>:<>
      <div className="fields">
        <label>知识类型<select value={p.kind} onChange={e=>patch({kind:e.target.value as Life["kind"]})}>{Object.entries(classes).map(([k,t])=><option key={k} value={k}>{t}</option>)}</select></label>
        <label>状态<select value={p.state} onChange={e=>patch({state:e.target.value as Life["state"]})}>
          {["active","exception","mistake","paused","retired"].map(k=><option key={k} value={k}>{k==="active"?"按日期生效":states[k as keyof typeof states]}</option>)}</select></label>
        <label>同类决策主题<input value={p.topic} onChange={e=>patch({topic:e.target.value})} placeholder="留空按相同问题比对"/></label>
        <label>平台代号<input disabled={!!x.platform} value={p.platform} onChange={e=>patch({platform:e.target.value})} placeholder="如 xhs，留空不限"/></label>
        <label>账号组<input value={p.segment} onChange={e=>patch({segment:e.target.value})} placeholder="只填匿名分组，如品牌号"/></label>
        <label>运营阶段<input value={p.stage} onChange={e=>patch({stage:e.target.value})} placeholder="如冷启动，留空不限"/></label>
      </div>
    </>}
    <div className="fields">
      <label>生效日<input type="date" value={p.from} onChange={e=>patch({from:e.target.value})}/></label>
      <label>失效日（当天起停用）<input type="date" value={p.until} onChange={e=>patch({until:e.target.value})}/></label>
    </div>
    {!fork&&<>
      {globalScope(p)&&x.expected!=="manual"&&<label className="checkbox"><input type="checkbox" checked={p.evaluate} onChange={e=>patch({evaluate:e.target.checked})}/>参与通用入口评测</label>}
      {scoped(p)?<p className="subtle">限定经验仅在对应范围内核对，不进入通用入口规则和训练集。</p>:
        <label className="checkbox"><input type="checkbox" checked={p.training} onChange={e=>patch({training:e.target.checked})}/>允许申请训练 · 仍需单独授权和人工确认</label>}
      {p.state==="active"&&!!candidates.length&&<><h3>同时替代同范围的旧策略</h3>
        {candidates.map(y=><label className="checkbox" key={y.id}><input type="checkbox" checked={replace.includes(y.id)} onChange={e=>choose(e.target.checked?[...replace,y.id]:replace.filter(id=>id!==y.id))}/>#{y.id}　{text(y)}</label>)}</>}
    </>}
    <label>变更依据<input placeholder="例如平台规则调整，填写依据或内部文件编号" value={why} onChange={e=>reason(e.target.value)}/></label>
    {x.train&&<p className="warn">修订会取消原训练确认，需重新审核。</p>}
    <div className="row bottom"><label>审核人<input value={author} onChange={e=>who(e.target.value)}/></label>
      <button className="primary" disabled={!why.trim()||!author.trim()||(fork?(!p.from||(!answer.trim()&&expected==="manual")):(!replace.length&&JSON.stringify(start)===JSON.stringify(p)))} onClick={submit}>{fork?"保存新策略":"保存调整"}</button></div>
    {!!x.changes?.length&&<details><summary>变更历史 · {x.changes.length} 次</summary>
      {[...x.changes].reverse().map(h=><div className="why" key={h.revision}><small>{h.at.slice(0,10)} · {h.by}</small><p>{h.why}</p>
        {h.prior&&<p>原标注　{titles[h.prior.expected]}　{h.prior.answer||h.prior.reason}</p>}
        <p>{states[h.before.state]}　{span(h.before)} → {states[h.after.state]}　{span(h.after)}</p></div>)}</details>}
  </section>
}
