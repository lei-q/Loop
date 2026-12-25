import { createHash } from "node:crypto";
import type { ChatRequest } from "./chat";
import type { Mode } from "./chat-context";
import type { assemble } from "../prompts/assemble";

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
  const steps:Step[]=[];
  let catalogShown = false;
  function include(parts:typeof policy.parts, phase:"initial"|"expanded") {
    for (const p of parts) {
      // Never fingerprint or store the user's dynamic catalog text.
      if (p.id === "catalog" && !p.selected) {
        catalogShown = true;
        continue;
      }
      const body=p.selected ? req.aiSkills?.find(k=>k.id===p.id)?.instructions ?? p.text : p.text;
      steps.push({kind:p.selected?"selected":"policy",id:identifier(p.id)??"unknown",
        rev:version(body),chars:p.text.length,phase});
    }
  }
  include(policy.parts,"initial");
  const expanded = new Set<typeof policy.parts[number]>();
  function includeExpanded(parts: typeof policy.parts) {
    const fresh = parts.filter(p => !expanded.has(p));
    for (const p of fresh) expanded.add(p);
    include(fresh, "expanded");
  }
  function record(name:string,args:unknown,result:unknown,failed:boolean){
    const a=obj(args),r=obj(result);
    const bad=failed||!!r.error||r.ok===false||r.status==="failed"||r.status==="blocked";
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
  }
  function finish(initialTools:string[],pi:boolean):SkillTrace{
    const all=steps;
    const ids=(names:string[])=>names.map(identifier).filter((s):s is string=>!!s).slice(0,250);
    const offered=catalogShown?(req.skillCatalog??[]).filter(k=>pi || /^(operations|learning|platforms|execution)[.]/.test(k.id)).map(k=>k.id):[];
    const catalog=ids(offered),initial=ids(initialTools);
    const partial=all.length>120||catalog.length!==offered.length||initial.length!==initialTools.length;
    return {v:1,mode,steps:all.slice(0,120),catalog,initialTools:initial,...(partial?{partial:true}:{})};
  }
  return {record,finish,includeExpanded};
}
