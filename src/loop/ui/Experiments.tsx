import {useState} from "react";
import {loop, type AccountDetail} from "../api";
import {correctResearch,readings,record,verdicts,type ResearchEntry,type Evolution,type Decision} from "../evolution";
import {when,postDiscussion} from "../operations";
import type {Ctx} from "../LoopApp";
import {useHistory} from "./Portrait";
import { UserError } from "./developerMode";

const day=86400000;
type ActionMark={id:string;at:number;label:string;open:()=>void};
function Growth({data,select,activity}:{data:Evolution;select:(d:Decision)=>void;activity:ActionMark[]}){
  const points=data.snapshots.filter(p=>p.followers!=null);
  if(!points.length)return <p className="dim">首次采集粉丝数后，增长曲线会显示在这里。</p>;
  const values=points.map(p=>p.followers!);
  const min=Math.min(...values),max=Math.max(...values);
  const marks=data.events.filter(e=>e.at>=points[0].at-day);
  const actions=activity.filter(x=>x.at>=points[0].at-day);
  const times=[...marks,...actions].map(e=>e.at);
  const start=Math.min(points[0].at,...times);
  const end=Math.max(start+1,points[points.length-1].at,...times);
  const x=(at:number)=>55+(at-start)*630/(end-start);
  const y=(v:number)=>110-88*(v-min)/Math.max(max-min,1);
  return <>
    <svg viewBox="0 0 710 152" className="lab-graph" aria-label="粉丝数和决策时间线">
      {[min,...(max>min?[max]:[])].map(v=><g key={v}><path d={"M55 "+y(v)+"h630"} stroke="var(--line2)"/>
        <text x="48" y={y(v)+4} textAnchor="end" fontSize="11" fill="var(--fg2)">{v.toLocaleString()}</text></g>)}
      <polyline points={points.map(p=>x(p.at)+","+y(p.followers!)).join(" ")} stroke="var(--mint)" fill="none" strokeWidth="2"/>
      {points.map(p=><circle key={p.at} r="2.5" cx={x(p.at)} cy={y(p.followers!)} fill="var(--mint)"><title>{when(p.at)} · {p.followers} 粉丝</title></circle>)}
      {actions.map((e,i)=><g key={e.id} role="button" tabIndex={0} aria-label={e.label} onClick={e.open} onKeyDown={k=>{if(k.key==="Enter")e.open()}}>
        <title>{when(e.at)} · {e.label}</title>
        <path d={"M"+x(e.at)+" 10V113"} stroke="var(--blue)" opacity=".35" strokeDasharray="2 4"/>
        <rect x={x(e.at)-5} y={104-(i%3)*13} width="10" height="10" rx="2" fill="var(--blue)"/>
      </g>)}
      {marks.map((e,i)=><g key={e.id} role="button" tabIndex={0} aria-label={e.title+verdicts[e.verdict]} onClick={()=>select(e)} onKeyDown={k=>{if(k.key==="Enter")select(e)}}>
        <title>{when(e.at)} · {e.title} · {verdicts[e.verdict]}</title>
        <line x1={x(e.at)} x2={x(e.at)} y1="10" y2="115" stroke="var(--fg4)" strokeDasharray="3 5"/>
        <circle cx={x(e.at)} cy={16+i%4*18} r="6" fill={e.verdict==="stop"?"var(--red)":e.verdict==="keep"?"var(--mint)":"var(--amber)"}/>
      </g>)}
      <text x="55" y="139" fontSize="12" fill="var(--fg3)">{when(start)}</text>
      <text x="685" y="139" fontSize="12" textAnchor="end" fill="var(--fg3)">{when(end)}</text>
    </svg>
    {!!actions.length && <details><summary>■ 发布与复盘 · {actions.length} 次</summary>
      {actions.slice().sort((a,b)=>b.at-a.at).map(e=><button className="plain op-line" key={e.id} onClick={e.open}>{when(e.at)} · {e.label} ↗</button>)}
    </details>}
    <small>粉丝数 · 最近 90 天，最多 360 次采集。虚线标出试验与决策时间，不能单凭前后变化判断原因。</small>
  </>;
}

const statuses = {hypothesis:"待验证", corrected:"你已纠正", withdrawn:"已撤回", stale:"待复查", superseded:"历史版本"};

function Research({data,account,ctx,refresh,choose}:{
  data:Evolution; account:string; ctx:Ctx; refresh:()=>void; choose:(id:string)=>void;
}) {
  const [editing, edit] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const rows = data.research ?? [];
  const current = rows.filter(r=>r.status!=="superseded");
  const job = data.job;
  if (!job && !current.length && !data.analyses?.length) return null;
  async function save(row:ResearchEntry, correction:string|null) {
    setBusy(true);
    try {
      await correctResearch(account,row.id,correction);
      edit("");
      refresh();
      ctx.refresh();
    } catch (e) { ctx.toast(String(e),true); refresh(); }
    finally { setBusy(false); }
  }
  return <section className="research-list">
    <h4 className="h4">账号研究</h4>
    {job && <small role="status">{job.running ? "正在复盘" : job.error ? job.error +
      (job.due===Number.MAX_SAFE_INTEGER ? " · 有新资料后再分析" : " · 重试于 " + when(job.due)) : "等待复盘"}</small>}
    {!!data.analyses?.length && <details>
      <summary>近期主动复盘 · {when(data.analyses[0].at)}</summary>
      {data.analyses.map((item,i)=><p key={i}><small>{when(item.at)}</small>　{item.summary}</p>)}
    </details>}
    {current.map(row => {
      const older = rows.filter(v=>v.topic===row.topic && v.id!==row.id);
      const linked = ctx.today?.cycle?.work.filter(w => w.accountId===account && w.researchId===row.id) ?? [];
      const active = row.status!=="withdrawn";
      const state = active && row.reviewAt<=Date.now() ? "stale" : row.status;
      return <details key={row.id}>
        <summary>{row.question} · <small>{statuses[state]}</small></summary>
        <p>{row.finding}</p>
        <small>观察于 {when(row.observedAt)}{active && " · 复查于 "+when(row.reviewAt)}</small>
        {row.sameGoal===false && <p>账号目标或绑定已变化，按当前目标重新研究。</p>}
        {row.goal && <p>当时的目标　{row.goal}</p>}
        <p>适用范围　{row.scope}</p>
        <p>反例与缺口　{row.counter}</p>
        <p>当时的建议　{row.next}</p>
        <small>来源　{(row.sourceLabels ?? row.sources).join("、")}</small>
        {linked.map(work => <p key={work.id}>应用于　{work.title || work.topic} · {work.lesson || work.feedback || "等待结果"}</p>)}
        {older.length>0 && <details><summary>历史版本（{older.length}）</summary>
          {older.map(old=><p key={old.id}>{when(old.at)} · {old.finding}<br/><small>{old.counter} · {(old.sourceLabels??old.sources).join("、")}</small></p>)}
        </details>}
        {active && <div className="op-actions">
          <button className="btn sm" onClick={()=>ctx.openChat({key:"review:"+row.id,accountId:account,title:row.question,
            evidence:["研究版本 "+row.id,statuses[state],row.finding,row.counter,...row.sources].join("\n"),
            prompt:row.sameGoal===false ? "请按当前目标重新研究这个问题。依据充分时另建记录。" : "请复查这条判断。结合新证据说明是否需要改变建议，证据足够时更新原记录。"})}>复查依据</button>
          {row.trial && <button className="btn sm" onClick={()=>choose(row.trial!)}>查看关联试验</button>}
          <button className="btn sm" onClick={()=>{edit(row.id);setText("")}}>纠正或撤回</button>
        </div>}
        {editing===row.id && <fieldset disabled={busy}>
          <label>你对这条判断的纠正<textarea value={text} maxLength={600} onChange={e=>setText(e.target.value)}/></label>
          <div className="op-actions">
            <button className="btn sm pri" disabled={!text.trim()} onClick={()=>save(row,text)}>保存纠正</button>
            <button className="btn sm" onClick={()=>save(row,null)}>撤回此判断</button>
            <button className="btn sm" onClick={()=>edit("")}>取消</button>
          </div>
        </fieldset>}
      </details>;
    })}
  </section>;
}

export function Experiments({ctx,d,title="",reload}:{ctx:Ctx;d:AccountDetail;title?:string;reload:()=>void}){
  const a=d.account!;
  const {data,error,refresh}=useHistory(a.id,d);
  const [name,rename]=useState(title);
  const [idea,write]=useState("");
  const [note,annotate]=useState("");
  const [chosen,choose]=useState("");
  const [busy,wait]=useState(false);
  const [creating,create]=useState(false);
  if(error)return <p className="down"><UserError error={error} /> <button className="btn sm" onClick={refresh}>重试</button></p>;
  if(!data)return <p className="dim">正在读取采集记录…</p>;
  const latest=Array.from(new Map(data.events.map(e=>[e.trial,e])).values()).reverse();
  const active=latest.find(e=>e.trial===chosen)??latest.find(e=>e.title===title)??(!title?latest[0]:undefined);
  const events=data.events.filter(e=>e.trial===active?.trial);
  const subject=active?.title || title;
  const rows=subject?readings(data.snapshots,subject):[];
  const posts=d.snapshot?.posts??[];
  const index=posts.findIndex(p=>p.title===subject);
  const ratio=d.vsUsual[index]?.ratio;
  const match=d.contents.filter(c=>c.title===subject);
  const works=ctx.today?.cycle?.work.filter(w=>w.accountId===a.id && (active && w.trial ? w.trial===active.trial : w.title===subject))??[];
  const work=works.length===1?works[0]:undefined;
  const why=work?.evidence || work?.brief || (match.length===1?match[0].brief:"");
  const open=active && (active.verdict==="test"||active.verdict==="extend");
  const saved=active && "【"+verdicts[active.verdict]+"】"+active.title+" · "+active.hypothesis+"。观察结果："+active.note;
  const remembered=d.memories.some(m=>m.text===saved);
  async function save(verdict:Decision["verdict"]){
    wait(true);
    try{
      const id=await record(a.id,verdict==="test"?{title:name,hypothesis:idea,verdict}:{trial:active?.trial,previous:active?.id,note,verdict});
      if(verdict==="test"){choose(id);write("");rename("");create(false)}
      annotate("");refresh();reload();ctx.refresh();ctx.toast("已记录，现有任务安排保持不变");
    }catch(e){ctx.toast(String(e),true);refresh()}finally{wait(false)}
  }
  async function remember(){
    if(!saved||!active)return;
    wait(true);
    try{await loop.addMemory(a.id,active.verdict==="keep"?"pattern":"lesson",saved);reload();ctx.refresh();ctx.toast("已写入本号记忆")}
    catch(e){ctx.toast(String(e),true)}finally{wait(false)}
  }
  const pick=(e:Decision)=>{choose(e.trial);annotate("");create(false)};
  return <section className="card lab" id="experiments">
    <div className="op-heading"><h3>增长与试验</h3><span className="sp"/>
      <button className="btn sm" onClick={()=>{rename(subject);create(!creating)}}>{creating?"收起":"＋ 记录试验"}</button>
    </div>
    <Research data={data} account={a.id} ctx={ctx} refresh={refresh} choose={choose}/>
    {creating && <div className="insight">
      <label>内容或改变的动作<input value={name} placeholder="例如，把早餐教程改成清单" onChange={e=>rename(e.target.value)}/></label>
      <label>为什么尝试，准备比较什么<textarea value={idea} placeholder="只换首图，比较接下来两篇的收藏比" onChange={e=>write(e.target.value)}/></label>
      <button className="btn sm pri" disabled={busy||!name.trim()||!idea.trim()} onClick={()=>save("test")}>记下假设</button>
    </div>}
    <Growth data={data} select={pick} activity={[
      ...(ctx.today?.cycle?.work??[]).filter(w=>w.accountId===a.id && w.submittedAt && w.runId)
        .map(w=>({id:"work-"+w.id,at:w.submittedAt!,label:(w.verification?"已核实公开":"已提交")+" · "+(w.title||w.topic),open:()=>ctx.trace(w.runId)})),
      ...(ctx.today?.cycle?.reviews??[]).filter(r=>r.accountId===a.id && r.runId)
        .map(r=>({id:"review-"+r.id,at:r.at,label:"复盘 · "+(r.action||r.strategy),open:()=>ctx.trace(r.runId)})),
    ]}/>
    <div className="op-actions">{latest.map(e=><button className={"btn sm "+(active?.trial===e.trial?"pri":"")} key={e.id} disabled={busy} onClick={()=>pick(e)}>{e.title} · {verdicts[e.verdict]}</button>)}</div>
    {subject && <div className="lab-record">
      <h3>{subject}</h3>
      {works?.filter(w=>w.trial && w.trial===active?.trial).map(w=><p key={w.id}>关联工作　{w.title || w.topic} · {w.lesson || w.feedback || "等待结果"}</p>)}
      <p>为什么发 · {why||active?.hypothesis||"未记录原始意图，可补充后续试验假设。"}</p>
      {index>=0 && <p>比平时 · {ratio==null?"样本不足":ratio+" 倍"} {work?.lesson}</p>}
      {!!rows.length && <details open><summary>按标题匹配的历史读数 · {rows.length} 次</summary>
        <table><thead><tr><th>实际采集时间</th><th>赞</th><th>藏</th><th>评</th></tr></thead>
          <tbody>{rows.map(({at,post:p})=><tr key={at}><td>{when(at)}</td><td>{p.likes??"—"}</td><td>{p.saves??"—"}</td><td>{p.comments??"—"}</td></tr>)}</tbody></table>
        <small>同一快照中重名的作品不计入。跨时间重名时请对照平台核实。</small>
      </details>}
      {work?.metrics.map((m,i)=><p key={i}>{when(m.at)} · {m.source} · 赞 {m.likes} · 藏 {m.saves} · 评 {m.comments}</p>)}
      {events.map(e=><div className="lab-record" key={e.id}><small>{when(e.at)} · {verdicts[e.verdict]}</small>
        <p>{e.verdict==="test"?e.hypothesis:""} {e.note}</p></div>)}
      {open && <><label>记录对照结果与下一步<textarea value={note} placeholder="例如，两篇收藏比都提高了，下周继续使用相同结构" onChange={e=>annotate(e.target.value)}/></label>
        <div className="op-actions">{(["extend","keep","stop"] as const).map(v=><button key={v} disabled={busy||!note.trim()} className="btn sm" onClick={()=>save(v)}>{verdicts[v]}</button>)}</div></>}
      <div className="op-actions">
        {active && !open && <button disabled={busy||remembered} className="btn sm pri" onClick={remember}>{remembered?"已写入本号记忆":active.verdict==="stop"?"记为教训":"记为可复用规律"}</button>}
        <button className="btn sm" onClick={()=>ctx.openChat({key:"post:"+a.id+":trial:"+(active?.id||subject),title:subject+" · 下一轮",accountId:a.id,
          evidence:[index>=0?postDiscussion(d,index).evidence:"",why,active?.hypothesis,active?.note,active&&verdicts[active.verdict]].filter(Boolean).join("\n"),
          prompt:"结合已有记录，拟定下一轮内容计划，列明保留和调整的变量，先给我看。"})}>带着结果讨论下一轮</button>
      </div>
    </div>}
  </section>
}
