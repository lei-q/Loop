import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Sheet } from "./Sheet";
import { Approval, ApprovalAnswer, loop, onApproval, RISK, schedText, skillTitle, TRUST } from "../api";
import { Icon } from "./icons";

/**
 * A tool wants to write or run something: this card asks, on whatever page the user is on (the
 * answer may be wanted while they look at something else). One at a time, the oldest first.
 * No answer in five minutes counts as a no (Loop says so by closing the card).
 */
export function useApproval(toast:(t:string,bad?:boolean)=>void) {
  const [queue, setQueue] = useState<Approval[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => onApproval((a) => {
    setQueue((q) => (a.closed ? q.filter((x) => x.id !== a.id) : q.some((x) => x.id === a.id) ? q : [...q, a]));
  }), []);
  const cur = queue[0];
  if (!cur) return null;
  const answer = async (d: ApprovalAnswer) => {
    setBusy(true);
    try { await loop.extApprove(cur.id, d); setQueue(q=>q.filter(x=>x.id!==cur.id)); } catch (e) { toast(String(e), true); }
    setBusy(false);
  };

  const answerQuestion = async (text: string) => {
    setBusy(true);
    try { await loop.computerQuestionAnswer(cur.id, text); } catch (e) { toast(String(e), true); }
    setQueue((q) => q.filter((x) => x.id !== cur.id));
    setBusy(false);
  };
  return {cur, answer, answerQuestion, busy, remaining:queue.length-1};
}

type Request = NonNullable<ReturnType<typeof useApproval>>;

function valueText(key:string,value:unknown):string {
  if (typeof value==="boolean") return value?"是":"否";
  if (Array.isArray(value)) return value.length ? value.map(v=>valueText("",v)).join("\n") : "无";
  if (value && typeof value==="object") {
    return Object.entries(value).map(([k,v])=>k+" · "+valueText(k,v)).join("\n") || "无";
  }
  const text=String(value??"");
  if(key==="trust") return TRUST[text]??text;
  if(key==="schedule") return schedText(text)+(text.includes(" jitter ")?"，随机顺延 "+text.split(" jitter ")[1]:"");
  if(key==="skill" && skillTitle(text)!==text) return skillTitle(text)+"（"+text+"）";
  return text || "（空）";
}

export function PlanReview({request,inline=false}:{request:Request;inline?:boolean}) {
  const {cur,answer,busy,remaining}=request;
  // Open the confirmation surface as soon as the plan arrives.
  const [review,setReview]=useState(true);
  const section=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const node=section.current;
    const list=node?.closest(".msgs");
    if(!node || !list) return;
    node.scrollIntoView({block:node.offsetHeight+32>list.clientHeight?"start":"nearest"});
  },[review]);
  const preview=cur.preview;
  const title=preview?.label || cur.args.split("\n")[0] || "执行计划";
  const actions=<div className="plan-actions">
    <button className="btn gh" disabled={busy} onClick={()=>answer("deny")}>取消计划</button>
    {review
      ? <button key="confirm" className="btn pri" disabled={busy} onClick={()=>answer("once")}>{busy?"提交中…":"确认执行"}</button>
      : <button key="review" className="btn" disabled={busy} onClick={()=>setReview(true)}>核实计划 <Icon name="arrowRight" size={15}/></button>}
  </div>;
  const details=<div className="plan-details">
    {preview?.fields.length ? <dl>{preview.fields.map(([key,label,value])=>
      <div key={key}><dt>{label}</dt><dd>{valueText(key,value)}</dd></div>)}</dl>
      : <div className="plan-summary">{cur.args}</div>}
    {cur.tainted && <p>操作内容可能来自外部页面或工具，请仔细核对。</p>}
    <small>仅确认本次操作。5 分钟内未确认将自动取消。</small>
  </div>;
  if (!inline) return review
    ? <Sheet icon={<Icon name="shield"/>} title="核实执行计划" sub={title} width={570} onClose={()=>setReview(false)} foot={actions}>{details}</Sheet>
    : <button className="btn plan-notice" onClick={()=>setReview(true)}><Icon name="shield" size={16}/>打开核实计划</button>;
  return <>
    <section ref={section} className="plan-review" aria-label="执行计划" aria-live="polite">
      <div className="plan-kicker"><Icon name="shield" size={16}/>待确认 · 尚未执行{remaining>0 && " · 另有 "+remaining+" 项等待处理"}</div>
      <h3>{title}</h3>
      <p>计划已打开，请核对操作范围。5 分钟内未确认将自动取消。</p>
      {actions}
    </section>
    {review && <Sheet icon={<Icon name="shield"/>} title="核实执行计划" sub={title} width={570} onClose={()=>setReview(false)} foot={actions}>{details}</Sheet>}
  </>;
}

export function ApprovalDock({request}:{request:Request}) {
  const {cur,answer,answerQuestion,busy,remaining}=request;
  if (cur.kind==="plan") return <PlanReview key={cur.id} request={request}/>;
  const question = cur.kind === "computer-question" && cur.questions?.[0];
  const install = cur.kind === "install";
  const what = cur.level === "exec" ? "执行" : "写入";
  const once = install || cur.tainted === true; // only this one time: nothing is remembered for the topic or for good
  return (
    <div className="apv" role="alertdialog" aria-label="需要你允许" aria-live="assertive">
      <div className="apv-h">
        <span className={`apv-ic ${cur.level}`} aria-hidden><Icon name={cur.level === "exec" ? "warning" : "edit"} size={16}/></span>
        <div className="apv-t">
          <b>{install ? "Loop 想帮你安装下面这些" : `Loop 想${what}：${cur.server} · ${cur.tool}`}</b>
          <span className="dim">{install ? "装之前先给你看里面有什么，你点了允许才装" : `${RISK[cur.level]}类操作，你允许了才会做`}{remaining ? ` · 还有 ${remaining} 个在等` : ""}</span>
        </div>
      </div>
      {cur.tainted && <div className="dim" role="note">这次调用的参数可能来自刚读到的屏幕、网页或外部工具的内容（别人写的文字）：看清楚再允许。这类调用每次都要问你。</div>}
      <pre className="apv-args" title={install ? "要安装的内容" : "这次调用带的参数"}>{cur.args || "（没有参数）"}</pre>
      {question && <div className="apv-question"><b>{question.header || "Codex 想问你"}</b><p>{question.question}</p>{question.options?.map((o) => <button className="btn" disabled={busy} key={o.label} onClick={() => answerQuestion(o.label)}>{o.label}</button>)}{question.isOther !== false && <input disabled={busy} placeholder="输入你的回答，回车提交" onKeyDown={(e) => { if (e.key === "Enter" && e.currentTarget.value.trim()) answerQuestion(e.currentTarget.value.trim()); }} />}</div>}
      <div className="apv-b">
        <button className="btn pri" disabled={busy} onClick={() => answer("once")}>{install ? "允许安装" : "允许这一次"}</button>
        {!once && <button className="btn" disabled={busy} onClick={() => answer("thread")} title="这个话题里，这个操作不再问">这个话题都允许</button>}
        {!once && <button className="btn gh" disabled={busy} onClick={() => answer("always")} title="以后都不再问，可以在设置的 MCP 页面收回">始终允许</button>}
        <span className="sp" />
        <button className="btn danger" disabled={busy} onClick={() => answer("deny")}>{install ? "不装" : "不允许"}</button>
      </div>
    </div>
  );
}
