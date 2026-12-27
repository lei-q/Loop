import {useState} from "react";
import {diagnose,components,recorded,kindNames,name,path,candidates} from "./diagnose";
import {titles,type Sample,type Store} from "./domain";
import type {Step} from "../../planner/skill-trace";

const states={called:"已调用",failed:"报错",loaded:"已加载",pending:"待确认"};
const modes:Record<string,string>={full:"完整对话",metrics:"指标采集",account:"账号查询",writing:"写作",answer:"简短回答"};
export function Path({x}:{x:Sample}){
  const steps=path(x),diagnosis=diagnose(x);
  if(!x.flow)return <p className="missing">这条回答没有调用记录，无法还原当时的技能和工具。</p>;
  return <div className="trace">
    <div className="row"><b>这条回答经过了什么</b><small>{x.flow.partial?"部分记录":modes[x.flow.mode]??"对话"}{x.source==="链路示例"?" · 模拟":""}</small></div>
    <div className="chain">{steps.map((t,i)=><span key={i} className={t.status==="failed"?"failure":""}>
      <small>{t.agent?t.agent+" · ":""}{kindNames[t.kind]}</small>{name(t.id)}{t.status==="failed"?" · 报错":""}</span>)}
      <span>生成回答</span></div>
    {recorded(x)&&recorded(x)!=="skip"&&<small>小红书规则只记录当时给模型的建议，手机实际打开的页面还需核实。</small>}
    {diagnosis&&<p className="why">{diagnosis}</p>}
    <details><summary>查看标识、版本和调用状态</summary>
    {x.flow.catalog&&<p>主对话提供的可选技能　{x.flow.catalog.join("、")||"无"}</p>}
    {x.flow.initialTools&&<p>初始工具　{x.flow.initialTools.join("、")||"无"}</p>}
    {steps.map((t,i)=><div className="traceRow" key={i}><code>{i+1}. {t.id} {t.rev&&"· "+t.rev}</code>
      <small>{t.phase && (t.phase==="initial"?"初始 · ":"补载 · ")}{t.chars!=null&&t.chars+" 字符 · "}{t.status?states[t.status]:"已提供"}</small></div>)}
    <small>规则表示当时提供给模型的说明。工具调用不代表任务最终成功。部分历史记录可能缺失技能名称。</small></details>
  </div>
}
type Props={s:Store;demo:boolean;go:(tab:number,id?:number)=>void;save:(action:unknown,message:string)=>Promise<boolean>};
function action(step:Step,cases:Sample[]){
  if(cases.some(x=>path(x).some(t=>t.id===step.id&&t.status==="failed")))return "优先检查报错和调用条件。确认参数、权限或执行环境是否异常，暂不改技能正文。";
  const wrong=cases.filter(x=>x.status==="accepted"&&x.issue!=="判断正确"&&x.expected!=="manual"&&recorded(x)!==undefined&&recorded(x)!==x.expected);
  if(wrong.length)return wrong.length+" 条纠正中，当时的入口建议与人工期望不同。先验证入口选择，再考虑修改技能内容。";
  if(step.kind==="flow"||step.kind==="script")return "核对脚本是否真正执行、覆盖哪些数据。登记成功不等于任务完成。";
  if(step.kind==="skill"||step.kind==="selected"||step.kind==="policy")return "固定同一批输入和可用数据，只替换这一项说明，对比新旧回答。未做对照前不能确定它是原因。";
  return "对照同类正确样本，核对缺失的数据、执行结果和最终答复。";
}
export function Diagnostics({s,demo,go,save,evolve=false,manage}:Props&{evolve?:boolean;manage?:(id:string,context:string)=>void}){
  const [choice,select]=useState("");
  const [scope,setScope]=useState("all");
  const groups=components(s);
  const rows=groups.filter(b=>scope==="all"||(scope==="skills"?["policy","skill","selected","file"].includes(b.step.kind):b.failed>0));
  const key=(t:Step)=>[t.kind,t.id,t.agent,t.rev].join("|");
  const active=rows.find(b=>key(b.step)===choice)??rows[0];
  const ideas=evolve?candidates(s):[];
  const covered=s.samples.filter(x=>x.flow&&x.status!=="excluded").length;
  const unseen=s.samples.filter(x=>!x.flow&&x.status!=="excluded").length;
  if(evolve)return <>
    {ideas.map(p=><section key={p.key} className="recommend">
      <div className="row"><b>{demo?"示例建议":"待审核建议"} · 小红书数据判断</b><small>{p.dismissed?"已搁置":p.blocked?"需复核":"本地回放通过"}</small></div>
      <h2>{p.improved.length} 条纠正可以一起处理</h2>
      <p>{p.reason}</p>
      {p.inferred.length>0&&<><p className="warn">其中 {p.inferred.length} 条根据用户纠正推断。采纳时一并确认这些入口标签，仅作本地回归，不授权训练。</p>
        {p.inferred.map(x=><p key={x.id}>#{x.id}　{x.question} → {x.correction}</p>)}</>}
      <div className="row chips">{p.improved.map(x=><button key={x.id} onClick={()=>go(0,x.id)}>#{x.id}　{x.question}</button>)}</div>
      <div className="row bottom"><span>判断符合　{p.counts.prior}/{p.counts.total} → <b className="mint">{p.counts.passed}/{p.counts.total}</b>　退步 {p.counts.broken}</span>
        <button onClick={()=>save({type:"candidate",parent:s.rounds.length,signature:p.signature,author:demo?"示例审核员":localStorage.getItem("reviewer")||"本机审核员",decision:p.dismissed?"restore":"dismiss"},p.dismissed?"已恢复建议":"已搁置建议")}>{p.dismissed?"恢复建议":"搁置"}</button>
        <button className="primary" disabled={p.blocked||p.dismissed} onClick={async()=>{
          if(await save({type:"candidate",parent:s.rounds.length,signature:p.signature,decision:"approve",author:demo?"示例审核员":localStorage.getItem("reviewer")||"本机审核员"},"已保存到本地经验版本，尚未发布"))go(1);
        }}>采纳为本地版本</button></div>
      {p.controls.length+p.masked.length>0&&<p className="red">另有 {p.controls.length+p.masked.length} 条判断变化需复核，不能采纳。{[...p.controls,...p.masked].map(x=>"#"+x.id).join(" ")}</p>}
      {p.failed.map(([q,k])=><p key={q} className="red">边界检查未通过 · {q} 应为「{titles[k]}」</p>)}
      <small>另有 {p.checked-p.failed.length}/{p.checked} 条固定边界检查通过。仅验证入口建议，尚未验证最终回答。不会发布到用户端。</small>
    </section>)}
    {!ideas.length&&<div className="source"><div><b>暂无可批量采纳的入口调整</b><p>至少两条不同问法的纠正可由同一类已知规则修复时，会在这里显示建议。</p></div>
      <button onClick={()=>go(0)}>查看待审核</button></div>}
  </>;
  return <>
    <div className="filters">{[["all","全部环节"],["skills","技能与规则"],["errors","有报错"]].map(([k,t])=>
      <button key={k} aria-pressed={scope===k} onClick={()=>setScope(k)}>{t}</button>)}<small>{covered} 条有记录 · {unseen} 条无记录</small></div>
    {active?<div className="layout versions"><aside>
      {rows.map(b=><button className="item" key={key(b.step)} aria-pressed={b===active} onClick={()=>select(key(b.step))}>
        <div><span>{kindNames[b.step.kind]} {b.step.agent||""}</span><em>{b.cases.length} 条相关</em></div>
        <p>{name(b.step.id)}</p><small>{b.step.rev&&b.step.rev+" · "}纠正 {b.wrong}　正确 {b.correct}　报错 {b.failed}</small>
      </button>)}
    </aside>
    <section><small>{kindNames[active.step.kind]}　·　{active.step.id} {active.step.rev}</small>
      <h2>{name(active.step.id)}</h2>
      <p>{action(active.step,active.cases)}</p>
      {manage&&["skill","selected","file"].includes(active.step.kind)&&!active.step.id.includes(":")&&<button onClick={()=>manage(active.step.id,"排查环节 · "+active.step.id+" · "+active.failed+" 次报错")}>阅读与维护技能</button>}
      <h3>关联回答</h3>
      <small>同一回答可经过多个环节。关联次数不能证明错误来源。</small>
      {active.cases.map(x=><button key={x.id} className="ref" onClick={()=>go(0,x.id)}>
        <code>#{x.id}</code>{x.question}<span className="tag">{x.status==="pending"?"待审核":x.issue==="判断正确"?"正确":"已纠正"}</span>
      </button>)}
      <Path x={active.cases[0]}/>
      <small>上方展示第一条关联回答的记录。点击其他问题可查看完整问答。</small>
    </section></div>:<section className="empty">{scope==="errors"?"没有记录到报错":"暂时没有匹配的调用记录。新对话同步后会自动汇总。"}</section>}
  </>
}
