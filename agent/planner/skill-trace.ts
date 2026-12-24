import { createHash } from "node:crypto";
import type { ChatRequest } from "./chat";
import { inlineGuidance } from "../operations/social-operations";
import { skillCoordination } from "../skills/skill-coordination";
import { xhsDataAdvice } from "../operations/xhs-data";
import type { Mode } from "./chat-context";
import { decisionMaking } from "../../shared/decision-making";

export type Step = {
  kind:"policy"|"selected"|"skill"|"file"|"flow"|"script"|"tool"|"delegate";
  id:string; rev?:string; status?:"failed"|"called"|"loaded"|"pending";
  agent?:string;
};
export type SkillTrace = {v:1; mode:string; steps:Step[]; partial?:boolean; catalog?:string[]; initialTools?:string[]};
const version=(s:string)=>createHash("sha256").update(s).digest("hex").slice(0,10);
const identifier=(s:unknown)=>typeof s==="string" && /^[\p{L}\d_.:/-]{1,120}$/u.test(s) && !/\d{8}|:\/\//.test(s)?s:undefined;
const obj=(o:unknown):Record<string,unknown>=>o&&typeof o==="object"?o as Record<string,unknown>:{};

// Operational evidence only. Never retain prompts, arguments, results, file paths or reasoning.
export function traceTurn(req:ChatRequest,mode:Mode,root:boolean) {
  const steps:Step[]=[];
  if(root)steps.push({kind:"policy",id:"decision-making",rev:version(decisionMaking)});
  let full=false;
  function fullContext(){
    if(full)return;
    full=true;
    const ops=inlineGuidance(req),coord=skillCoordination(req);
    if(ops)steps.push({kind:"policy",id:"social-operations",rev:version(ops)});
    if(coord)steps.push({kind:"policy",id:"skill-coordination",rev:version(coord)});
    for(const k of req.aiSkills??[])steps.push({kind:"selected",id:identifier(k.id)??"unknown",rev:version(k.instructions)});
  }
  if(!root||mode==="full"||mode==="writing")fullContext();
  if(root && mode!=="writing"&&mode!=="metrics"){
    const advice=xhsDataAdvice(req);
    if(advice.route)steps.push({kind:"policy",id:"xhs.data."+advice.route,rev:version(advice.hint)});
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
    if(name==="load_capabilities"&&!bad)fullContext();
  }
  function finish(children:{agent:string;status:string;childTrace?:unknown}[],initialTools:string[],pi:boolean):SkillTrace{
    const all=steps.slice();
    for(const child of children){
      const agent=identifier(child.agent)??"unknown";
      all.push({kind:"delegate",id:agent,status:child.status==="failed"?"failed":"called"});
      const nested=obj(obj(obj(child.childTrace).patches).flow).steps;
      if(Array.isArray(nested))for(const step of nested)all.push({...step,agent});
    }
    const ids=(names:string[])=>names.map(identifier).filter((s):s is string=>!!s).slice(0,250);
    const offered=full?(req.skillCatalog??[]).filter(k=>pi || /^(operations|learning|platforms|execution)[.]/.test(k.id)).map(k=>k.id):[];
    const catalog=ids(offered),initial=ids(initialTools);
    const partial=all.length>120||catalog.length!==offered.length||initial.length!==initialTools.length;
    return {v:1,mode,steps:all.slice(0,120),catalog,initialTools:initial,...(partial?{partial:true}:{})};
  }
  return {record,finish};
}
