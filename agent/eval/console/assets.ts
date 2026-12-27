import {lstatSync,readFileSync,readdirSync} from "node:fs";
import {join,resolve} from "node:path";
import {promptCatalog} from "./prompt-catalog";
import type {Asset} from "./domain";

// This source set contains only repository-owned material. No arbitrary path,
// installed plugin, local model setting or customer-authored skill is read.
export function publicAssets(root=resolve(import.meta.dir,"../../..")) {
  const entries:Asset[]=[];
  function add(kind:Asset["kind"],id:string,body:string) {
    if(!body.trim()||body.length>60000)return;
    body=body.replaceAll("\r\n","\n");
    entries.push({kind,id,body,rev:digest(body)});
  }
  for(const {id,body,prompt} of promptCatalog) entries.push({kind:"系统提示词",id:"prompt/"+id,body,rev:digest(body),prompt});
  const base=join(root,"skills");
  function scan(dir:string,prefix:string,depth:number){
    if(!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory())return;
    for(const e of readdirSync(dir,{withFileTypes:true})){
      if(e.name.startsWith("."))continue;
      const id=prefix+"/"+e.name;
      const path=join(dir,e.name);
      if(e.isDirectory()&&depth<2&&(depth===0||e.name==="references"))scan(path,id,depth+1);
      if(!e.isFile()||!e.name.endsWith(".md")||(depth===1&&e.name!=="SKILL.md")||lstatSync(path).size>120000)continue;
      add(id.startsWith("platforms/")?"平台知识":"Skill",id,readFileSync(path,"utf8"));
    }
  }
  for(const k of ["ai","general","execution","operations","learning","platforms"])scan(join(base,k),k,0);
  return entries;
}
export const digest=(body:string)=>new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0,16);
