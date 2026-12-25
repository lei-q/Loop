import {useEffect, useState} from "react";
import {loop, type AiSkill} from "../api";
import type {Ctx} from "../LoopApp";
import {Sheet} from "./Sheet";
import {Icon} from "./icons";
import {startTeach, useTeach} from "./Teach";

export function QuickSheet({ctx,close,teach}:{ctx:Ctx;close:()=>void;teach:boolean}){
  const recording=useTeach();
  const [skills, setSkills] = useState<AiSkill[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (teach) return;
    let live = true;
    loop.chatSkills().then(items => {
      if (live) setSkills(items.filter(k => k.source === "builtin" && k.id.startsWith("xhs.")));
    }).catch(e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [teach]);
  if(teach) return <Sheet icon="●" title="示范给它看" width={500} onClose={close} sub="选择一部本地手机，开始记录你在投屏中的操作">
    {recording.phoneId?<button className="btn" onClick={()=>{close();ctx.pip(recording.phoneId!)}}>继续当前示范</button>:<>
      {ctx.phones.filter(p=>!p.cloud).map(p=><button key={p.id} className="plain day-event" onClick={()=>{close();void startTeach(ctx,p.id)}}>
        <Icon name="phone"/><span>{p.name}<small>{p.model}</small></span><b>开始示范</b>
      </button>)}
      {!ctx.phones.some(p=>!p.cloud)&&<button className="btn" onClick={ctx.addPhone}>连接本地手机</button>}
    </>}
  </Sheet>
  function discuss(skill?: AiSkill) {
    const source = document.querySelector<HTMLElement>("[data-active-account]")?.dataset.activeAccount;
    const account = ctx.today?.accounts.find(a => a.id === source && (!skill || a.platform === "xhs") && !["bad", "paused"].includes(a.status));
    close();
    ctx.openChat({
      key: "task:" + crypto.randomUUID(), accountId: account?.id, skill,
      title: skill ? "小红书 · " + skill.name : "交代一件事",
      evidence: skill?.description ?? "",
      prompt: skill ? "请帮我安排小红书" + skill.name + "，先和我核对要求。" : "",
    });
  }
  return <Sheet icon="＋" title="交代一件事" sub="直接说出目标，或选一个小红书技能后补充要求。" width={620} onClose={close}>
    <button className="btn pri" onClick={() => discuss()}><Icon name="chat"/>直接描述任务</button>
    {error && <p className="down">{error}</p>}
    {!skills && !error && <p role="status">正在读取技能…</p>}
    <div className="intent-list" style={{marginTop: 16}}>{skills?.map(skill =>
      <button key={skill.id} onClick={() => discuss(skill)}>
        <b>{skill.name}</b><small>{skill.description}</small>
      </button>
    )}</div>
  </Sheet>;
}
