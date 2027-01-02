import {useState} from "react";
import {skillTitle,type BillingView} from "../api";
import { UserError } from "./developerMode";

type Entry={id:string;kind:"income"|"expense";amount:number;proof:string};
type Book={entries:Entry[];minutes:Record<string,number>};
const money=(n:number)=>"¥"+n.toLocaleString("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2});
function read(key:string):Book {
  const raw=localStorage.getItem(key);
  return raw?JSON.parse(raw):{entries:[],minutes:{}};
}

export function ReturnLedger({v}:{v:BillingView}){
  const key="loop.returns."+v.monthStart;
  const [book,set]=useState(()=>read(key));
  const [kind,change]=useState<Entry["kind"]>("income");
  const [amount,input]=useState("");
  const [proof,note]=useState("");
  const [error,fail]=useState("");
  const rows=Object.entries(v.completed??{});
  const minutes=rows.reduce((sum,[id,n])=>sum+n*(book.minutes[id]??0),0);
  const income=book.entries.filter(e=>e.kind==="income").reduce((s,e)=>s+e.amount,0);
  const cost=v.month.costCny+book.entries.filter(e=>e.kind==="expense").reduce((s,e)=>s+e.amount,0);
  const save=(next:Book)=>{
    try{localStorage.setItem(key,JSON.stringify(next));set(next);fail("");return true}
    catch{fail("本机保存失败，请检查可用空间");return false}
  };
  return <section className="returns card op-block">
    <h3>本月投入与产出</h3>
    <div className="bil">
      <div><span>已记录收入</span><b>{income?money(income):"—"}</b></div>
      <div><span>AI 费用与补录成本</span><b>{money(cost)}</b></div>
      <div><span>收入 ÷ 已计成本</span><b>{cost>0 && income>0?(income/cost).toFixed(2)+"×":"—"}</b></div>
      <div><span>估算节省时间</span><b>{minutes?(minutes/60).toFixed(1)+" 小时":"—"}</b></div>
    </div>
    <details><summary>按流程估算时间 · 补录收入和支出</summary>
      <p className="dim">每次净省时间由你估计，扣除审核和返工。只计算本月已完成的次数，不将手机运行时长直接计为节省时间。</p>
      {rows.map(([id,n])=><div className="op-line" key={id}><b>{skillTitle(id)}</b><small>{n} 次</small><span className="sp"/>
        <label>每次净省 <input type="number" min="0" step="0.5" aria-label={skillTitle(id)+"每次净省分钟"}
          value={book.minutes[id]??""} onChange={e=>{
            const val=e.target.value;
            if(!Number.isFinite(+val)||+val<0)return;
            const minutes={...book.minutes};
            if(val)minutes[id]=+val;else delete minutes[id];
            save({...book,minutes});
          }}/> 分钟</label>
        <span>{book.minutes[id]!=null?(book.minutes[id]*n).toLocaleString()+" 分钟":"未估算"}</span>
      </div>)}
      {!rows.length && <small>本月暂无可估算的任务</small>}
      <p className="dim">按本月实际凭据录入合作收入、云手机租金等。数据仅存本机，金额由你核实。请勿重复录入 AI 费用。</p>
      <form className="op-line" onSubmit={e=>{
        e.preventDefault();
        if(!proof.trim() || !Number.isFinite(+amount)||+amount<=0)return;
        if(save({...book,entries:[...book.entries,{id:crypto.randomUUID(),kind,amount:+amount,proof:proof.trim()}]})){input("");note("")}
      }}>
        <select aria-label="收支类型" value={kind} onChange={e=>change(e.target.value as Entry["kind"])}><option value="income">收入</option><option value="expense">成本</option></select>
        <input required type="number" min="0.01" step="0.01" placeholder="金额 ¥" value={amount} onChange={e=>input(e.target.value)}/>
        <input required placeholder="来源或凭据编号" value={proof} onChange={e=>note(e.target.value)}/>
        <button className="btn sm">记一笔</button>
      </form>
      {book.entries.map(e=><div className="op-line" key={e.id}>{e.proof}<span className="sp"/>{e.kind==="income"?"+":"−"}{money(e.amount)}
        <button className="btn sm" onClick={()=>{if(confirm("移除此条收支记录？"))save({...book,entries:book.entries.filter(r=>r.id!==e.id)})}}>移除</button></div>)}
    </details>
    {error && <p role="alert"><UserError error={error} /></p>}
  </section>
}
