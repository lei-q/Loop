import { useState } from "react";
import { STAGES } from "./data";
import type { ReplyDirection } from "../sdk";
import type { ReplyMode } from "./replyMode";

export type Preferences = { stage?: number; personal?: boolean; goals?: Record<number, string>; followUp?: string; mode?:ReplyMode };
export const preferenceKey = "loop.business.directions.v1";
export function loadPreferences():Record<string, Preferences>{
  try { return JSON.parse(localStorage.getItem(preferenceKey) || "{}") ?? {}; }
  catch { return {}; }
}
export function direction(prefs:Preferences, estimated:number):ReplyDirection{
  const stage = prefs.stage ?? estimated;
  return { stage: STAGES[stage], goal: prefs.goals?.[stage] || "", personal: !!prefs.personal };
}

export function Direction({prefs, estimated, disabled, onApply, willDraft}:{
  prefs:Preferences; estimated:number; disabled:boolean; onApply:(next:Preferences)=>void; willDraft:boolean;
}) {
  const [editing, edit] = useState(false);
  const [draft, set] = useState<Preferences>({});
  const stage = draft.stage ?? estimated;
  const current = direction(prefs,estimated);
  const start = () => {set({...prefs,stage:prefs.stage??estimated});edit(true)};
  if (!editing) return <div className="direction">
    <button className="goal-link" title={current.goal || "设置阶段目的"} disabled={disabled} onClick={start}>
      <span>{current.stage}</span><b>{current.goal || "设置阶段目的"}</b>
    </button>
    <button type="button" className="personal" role="switch" aria-checked={current.personal}
      title="从你与 Loop 的日常对话中提取句长、标点和常用表达，只用于当前会话"
      disabled={disabled} onClick={()=>onApply({...prefs, personal:!current.personal})}>
      <i/>用我的语气
    </button>
  </div>;
  return <div className="direction editing">
    <div className="stage-line"><b>阶段目的</b>
      <select aria-label="对话阶段" disabled={disabled} value={stage} onChange={e=>set({...draft,stage:Number(e.target.value)})}>
        {STAGES.map((s,i)=><option key={s} value={i}>{s}{draft.goals?.[i]?" · 已设目的":""}</option>)}
      </select>
    </div>
    <textarea aria-label="阶段目的" rows={2} maxLength={240} disabled={disabled}
      placeholder="例如，先问清楚对方想做什么，暂时别谈价格"
      value={draft.goals?.[stage]??""}
      onChange={e=>set({...draft,goals:{...draft.goals,[stage]:e.target.value}})}/>
    <p>各阶段分别保存。只用当前阶段的目的，留空可清除。</p>
    <div className="acts">
      <button className="btn pri sm" disabled={disabled} onClick={()=>{
        const goals=Object.fromEntries(Object.entries(draft.goals??{}).map(([k,v])=>[k,v.trim()]).filter(([,v])=>v));
        onApply({...draft, stage, goals});edit(false);
      }}>{willDraft?"保存并起草":"保存"}</button>
      <button className="btn gh sm" onClick={()=>edit(false)}>取消</button>
    </div>
  </div>;
}
