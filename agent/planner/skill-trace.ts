import { supportsSkill } from "../skills/task-methods";
import { createHash } from "node:crypto";
import {observer} from "./live-trace";
import { toolFailed } from "./tool-outcome";
import type { ChatRequest } from "./chat";
import type { Mode } from "./chat-context";
import type { assemble } from "../prompts/assemble";
import { lensActive, lensSections } from "../../shared/lens";

export type Step = {
  kind:"policy"|"selected"|"skill"|"file"|"flow"|"script"|"tool"|"delegate";
  id:string; rev?:string; status?:"failed"|"called"|"loaded"|"pending";
  agent?:string; // legacy trace reader only
  chars?:number; phase?:"initial"|"expanded";
};
export type SkillTrace = {v:1; mode:string; steps:Step[]; partial?:boolean; catalog?:string[]; initialTools?:string[]};
const version=(s:string)=>createHash("sha256").update(s).digest("hex").slice(0,10);
const identifier=(s:unknown)=>typeof s==="string" && /^[\p{L}\d_.:/-]{1,120}$/u.test(s) && !/\d{8}|:\/\//.test(s)?s:undefined;
const obj=(o:unknown):Record<string,unknown>=>o&&typeof o==="object"?o as Record<string,unknown>:{};

// Operational evidence only. Never retain prompts, arguments, results, file paths or reasoning.
export function traceTurn(req:ChatRequest,mode:Mode,policy:ReturnType<typeof assemble>) {
  const live=observer(req);
  const steps:Step[]=[];
  let catalogShown = false;
  const automatic = (id:string) => req.aiSkills?.some(k => k.id === id && k.automatic);
  function include(parts:typeof policy.parts, phase:"initial"|"expanded") {
    if (lensActive()) {
      const sections = parts.map(p => ({ ...p, kind: p.selected ? "技能" : phase === "initial" ? "系统" : "补载",
        source: p.selected ? "aiSkills" : p.source ?? "agent/prompts/assemble.ts",
        reason: p.selected ? (automatic(p.id) ? "按本轮需求加载" : "用户选择") : phase === "expanded" ? "load_capabilities" : p.reason ?? mode + " · " + p.id,
      }));
      if (phase === "initial") {
        const user = req.messages.at(-1)?.text.split(/【关联资料|\n（附件：/)[0];
        for (const [kind,text] of [["运行背景",req.context],["计划",req.plan],["摘要",req.threadSummary],[req.wake ? "系统通知" : "用户原话",user]]) {
          if (kind && text?.trim()) sections.push({ kind, id:kind, text:text.trim(), source:"agent/planner/chat.ts", reason:"本轮消息" });
        }
      }
      lensSections(mode, sections, phase === "expanded");
    }
    for (const p of parts) {
      // Never fingerprint or store the user's dynamic catalog text.
      if (p.id === "catalog" && !p.selected) {
        catalogShown = true;
        live?.catalog((req.skillCatalog??[]).filter(k=>p.text.includes("- "+k.id+"「")).map(k=>k.id));
        continue;
      }
      const body=p.selected ? req.aiSkills?.find(k=>k.id===p.id)?.instructions ?? p.text : p.text;
      const auto = p.selected && automatic(p.id);
      steps.push({kind:auto?"skill":p.selected?"selected":"policy",id:identifier(p.id)??"unknown",
        ...(auto ? {status:"loaded" as const} : {}),
        rev:version(body),chars:p.text.length,phase});
      live?.policy(steps.at(-1)!,body,p.reason);
    }
  }
  include(policy.parts,"initial");
  const expanded = new Set<typeof policy.parts[number]>();
  function includeExpanded(parts: typeof policy.parts) {
    const fresh = parts.filter(p => !expanded.has(p));
    for (const p of fresh) expanded.add(p);
    include(fresh, "expanded");
  }
  function record(name:string,args:unknown,result:unknown,failed:boolean,key=""){
    const a=obj(args),r=obj(result);
    const bad = failed || toolFailed(result);
    const status=bad?"failed":r.status==="asking"||r.pending===true?"pending":"called";
    const tool=identifier(name)??"unknown";
    if(name==="use_skill"||name==="skill_file"){
      const id=identifier(a.id);
      const known=id&&(req.skillCatalog?.some(k=>k.id===id)||req.aiSkills?.some(k=>k.id===id));
      const loaded=!bad&&name==="use_skill"&&typeof r.instructions==="string";
      steps.push({kind:name==="use_skill"?"skill":"file",id:known?id:"unknown",
        status:loaded?"loaded":status,...(loaded?{rev:version(r.instructions as string)}:{})});
    }else if(name==="run_skill"){
      steps.push({kind:"flow",id:identifier(req.skills.find(k=>k.id===a.skill)?.id)??"unknown",status});
    }else if(name==="run_sma"){
      const id=identifier(a.script);
      steps.push({kind:"script",id:id&&/^[\w-]+\/[\w/-]+$/.test(id)?id:"unknown",status});
    }else{
      steps.push({kind:"tool",id:tool,status});
    }
    live?.end(key,name,result,steps.at(-1)!);
  }
  function finish(initialTools:string[],pi:boolean):SkillTrace{
    const all=steps;
    const ids=(names:string[])=>names.map(identifier).filter((s):s is string=>!!s).slice(0,250);
    const offered=catalogShown?(req.skillCatalog??[]).filter(k=>pi || supportsSkill(k)).map(k=>k.id):[];
    const catalog=ids(offered),initial=ids(initialTools);
    const partial=all.length>120||catalog.length!==offered.length||initial.length!==initialTools.length;
    return {v:1,mode,steps:all.slice(0,120),catalog,initialTools:initial,...(partial?{partial:true}:{})};
  }
  return {record,finish,includeExpanded,live};
}
