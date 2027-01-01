import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { Approval, ApprovalAnswer, loop, onApproval, RISK, schedText, skillTitle, TRUST } from "../api";
import { computerAction, isComputerApproval } from "../computerApproval";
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
    try {
      if (cur.operation === "alma") await loop.almaApprove(cur.id, d === "once" || d === "thread" ? "allow_once" : d === "always" ? "allow_always" : d === "deny" ? "deny" : "deny_with_reason");
      else await loop.extApprove(cur.id, d);
      setQueue(q=>q.filter(x=>x.id!==cur.id));
    } catch (e) { toast(String(e), true); }
    setBusy(false);
  };

  const answerQuestion = async (text: string) => {
    setBusy(true);
    try {
      if (cur.operation === "alma-question") await loop.almaQuestionAnswer(cur.id, text ? "accept" : "cancel", text ? [{ selected: [text] }] : undefined);
      else await loop.computerQuestionAnswer(cur.id, text);
      setQueue(q=>q.filter(x=>x.id!==cur.id));
    } catch (e) { toast(String(e), true); }
    setBusy(false);
  };
  return {cur, answer, answerQuestion, busy, remaining:queue.length-1};
}

type Request = NonNullable<ReturnType<typeof useApproval>>;

function useApprovalFocus(ref: RefObject<HTMLElement | null>, id: string, inline: boolean) {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const active = document.activeElement;
    if (inline && active instanceof HTMLElement && active !== document.body && node.contains(active)) return;
    const first = node.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])");
    (first ?? node).focus({ preventScroll: true });
  }, [id, inline, ref]);
}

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
  const section=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const node=section.current;
    const list=node?.closest(".msgs");
    if(!node || !list) return;
    node.scrollIntoView({block:node.offsetHeight+32>list.clientHeight?"start":"nearest"});
  },[cur.id]);
  useApprovalFocus(section, cur.id, inline);
  const preview=cur.preview;
  const title=preview?.label || cur.args.split("\n")[0] || "执行计划";
  const actions=<div className="plan-actions">
    <button className="btn sm" disabled={busy} onClick={()=>answer("once")}>{busy?"提交中…":"确认执行"}</button>
    <button className="btn sm" disabled={busy} onClick={()=>answer("deny")}>取消</button>
  </div>;
  const details=<div className="plan-details">
    {preview?.fields.length ? <dl>{preview.fields.map(([key,label,value])=>
      <div key={key}><dt>{label}</dt><dd>{valueText(key,value)}</dd></div>)}</dl>
      : <div className="plan-summary">{cur.args}</div>}
    {cur.tainted && <p>操作内容可能来自外部页面或工具，请仔细核对。</p>}
    <small>仅确认本次操作。5 分钟内未确认将自动取消。</small>
  </div>;
  return (
    <section ref={section} className={inline ? "plan-review" : "apv plan-review"} aria-label="执行计划" aria-live="polite">
      <div className="plan-kicker"><span className="pd or"/>等待确认{remaining>0 && " · 另有 "+remaining+" 项等待处理"}</div>
      <h3>{title}</h3>
      {details}
      {actions}
    </section>
  );
}

function ComputerApproval({ request, inline }: { request: Request; inline?: boolean }) {
  const {cur, busy, answer, remaining} = request;
  const [more, setMore] = useState(false);
  const section=useRef<HTMLElement>(null);
  const {title, scope, reason, notice} = computerAction(cur);
  useApprovalFocus(section, cur.id, !!inline);
  return <section ref={section} className={`apv computer-approval${inline ? " approval-inline" : ""}`} role={inline ? "group" : "alertdialog"} aria-label={title} aria-live="polite">
    <div className="plan-kicker"><Icon name="shield" size={16}/>需要你确认{remaining > 0 && ` · 还有 ${remaining} 项`}</div>
    <h3>{title}</h3>
    {reason && <p>{reason}</p>}
    {scope.length > 0 && <div className="approval-scope">{scope.map(line => <div key={line}>{line}</div>)}</div>}
    <p className="dim">{notice}</p>
    <details><summary>查看操作详情</summary><pre className="apv-args">{cur.args || "未提供操作详情"}</pre></details>
    {more && !cur.tainted && <div className="approval-scope">
      <p>扩大授权后，Loop 后续的电脑操作可以自动执行。始终允许会应用到所有话题，可在设置中撤回。</p>
      <div className="apv-b">
        <button className="btn sm" disabled={busy} onClick={()=>answer("thread")}>本话题都允许</button>
        <button className="btn sm" disabled={busy} onClick={()=>answer("always")}>始终允许</button>
      </div>
    </div>}
    <div className="apv-b">
      {!cur.tainted && <button className="btn gh sm" disabled={busy} aria-expanded={more} onClick={()=>setMore(!more)}>更多授权选项</button>}
      <span className="sp"/>
      <button className="btn" disabled={busy} onClick={()=>answer("deny")}>不允许</button>
      <button className="btn pri" disabled={busy} onClick={()=>answer("once")}>{busy?"提交中…":"允许这一次"}</button>
    </div>
  </section>;
}

export function ApprovalDock({request, inline=false}:{request:Request;inline?:boolean}) {
  const {cur,answer,answerQuestion,busy,remaining}=request;
  const section=useRef<HTMLElement>(null);
  useApprovalFocus(section, cur.id, inline);
  if (cur.kind==="plan") return <PlanReview key={cur.id} request={request} inline={inline}/>;
  if (isComputerApproval(cur))
    return <ComputerApproval key={cur.id} request={request} inline={inline}/>;
  const question = cur.kind === "computer-question" && cur.questions?.[0];
  if (question) return <section ref={section} className={`apv computer-approval${inline ? " approval-inline" : ""}`} role={inline ? "group" : "dialog"} aria-label="需要你补充" aria-live="polite">
    <h3>{question.header || "需要你补充"}</h3><p>{question.question}</p>
    <div className="apv-b">{question.options?.map(o => <button className="btn" disabled={busy} key={o.label}
      title={o.description} onClick={()=>answerQuestion(o.label)}>{o.label}</button>)}</div>
    {question.isOther !== false && <input type={question.isSecret?"password":"text"} disabled={busy} placeholder="输入你的回答，回车提交"
      onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing && e.currentTarget.value.trim()) answerQuestion(e.currentTarget.value.trim())}}/>}
    <button className="btn gh sm" disabled={busy} onClick={()=>answerQuestion("")}>跳过</button>
  </section>;
  const install = cur.kind === "install";
  const what = cur.level === "exec" ? "执行" : "写入";
  const once = install || cur.tainted === true;
  return (
    <div ref={node => { section.current = node; }} className={`apv${inline ? " approval-inline" : ""}`} role={inline ? "group" : "alertdialog"} aria-label="需要你允许" aria-live="polite">
      <div className="apv-h">
        <span className={`apv-ic ${cur.level}`} aria-hidden><Icon name={cur.level === "exec" ? "warning" : "edit"} size={16}/></span>
        <div className="apv-t">
          <b>{install ? "Loop 想帮你安装下面这些" : `Loop 想${what}：${cur.server} · ${cur.tool}`}</b>
          <span className="dim">{install ? "装之前先给你看里面有什么，你点了允许才装" : `${RISK[cur.level]}类操作，你允许了才会做`}{remaining ? ` · 还有 ${remaining} 个在等` : ""}</span>
        </div>
      </div>
      {cur.tainted && <div className="dim" role="note">这次调用的参数可能来自刚读到的屏幕、网页或外部工具的内容（别人写的文字）：看清楚再允许。这类调用每次都要问你。</div>}
      <pre className="apv-args" title={install ? "要安装的内容" : "这次调用带的参数"}>{cur.args || "（没有参数）"}</pre>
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
