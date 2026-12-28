import { useState } from "react";
import type { ReplyDirection } from "../sdk";


export type Preferences = { stage?: number; goal?: string; personal?: boolean; goals?: Record<number, string>; followUp?: string; mode?:"manual"|"draft"|"smart"; note?:string };
export const preferenceKey = "loop.business.directions.v1";
export function loadPreferences():Record<string, Preferences>{
  try { return JSON.parse(localStorage.getItem(preferenceKey) || "{}") ?? {}; }
  catch { return {}; }
}
export function direction(prefs:Preferences, _estimated:number):ReplyDirection{
  const legacyGoal = prefs.stage === undefined ? "" : prefs.goals?.[prefs.stage] || "";
  return { stage: "日常交流", goal: prefs.goal ?? legacyGoal, personal: !!prefs.personal };
}

export function Direction({prefs, estimated, disabled, onApply, willDraft}:{
  prefs:Preferences; estimated:number; disabled:boolean; onApply:(next:Preferences)=>void; willDraft:boolean;
}) {
  const [editing, edit] = useState(false);
  const [draft, set] = useState<Preferences>({});
  const current = direction(prefs,estimated);
  const start = () => {set({...prefs,goal:current.goal});edit(true)};
  if (!editing) return <div className="direction">
    <button className="goal-link" title={current.goal || "设置聊天目标"} disabled={disabled} onClick={start}>
      <span>{current.stage}</span><b>{current.goal || "设置聊天目标"}</b>
    </button>
    <button type="button" className="personal" role="switch" aria-checked={current.personal}
      title="从你与 Loop 的日常对话中提取句长、标点和常用表达，只用于当前会话"
      disabled={disabled} onClick={()=>onApply({...prefs, personal:!current.personal})}>
      <i/>用我的语气
    </button>
  </div>;
  return <div className="direction editing">
    <textarea aria-label="聊天目标" rows={2} maxLength={240} disabled={disabled}
      placeholder="例如，了解对方周末喜欢做什么，先别定时间"
      value={draft.goal??""}
      onChange={e=>set({...draft,goal:e.target.value})}/>
    <p>目标仅用于本会话，适合日常、朋友、同事和工作聊天。</p>
    <div className="acts">
      <button className="btn pri sm" disabled={disabled} onClick={()=>{
        onApply({...draft,goal:draft.goal?.trim()});edit(false);
      }}>{willDraft?"保存并给建议":"保存"}</button>
      <button className="btn gh sm" onClick={()=>edit(false)}>取消</button>
    </div>
  </div>;
}
