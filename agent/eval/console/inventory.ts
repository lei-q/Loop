import platforms from "../../../src/loop/platforms.json";
import {keys,titles} from "./domain";
import {readdirSync,readFileSync,lstatSync,existsSync} from "node:fs";
import {join,dirname,resolve} from "node:path";
import {homedir} from "node:os";
import { promptInventory } from "../../prompts/assemble";
import { focusedSystem } from "../../prompts/modes";
import { loopTools } from "../../skills/loop-tools";
import * as computer from "../../prompts/computer";
import * as phone from "../../prompts/phone";
import * as reflection from "../../prompts/reflection";
import * as operations from "../../prompts/operations";
import { reviewPolicy } from "../../prompts/review";
import { decisionReply } from "../../prompts/decision";
// Offline inventory only. The production model sidecar never imports the engine.
import * as engine from "../../../engine/src/prompts";

export const policies: Record<string,string> = {
  ...promptInventory, ...computer, ...phone, ...reflection, reviewPolicy, decisionReply,
  ...Object.fromEntries((["answer","account","writing","metrics","launch"] as const).map(m=>["mode."+m,focusedSystem(m)])),
  ...Object.fromEntries(Object.entries(operations).filter(([,v])=>typeof v==="string").map(([id,v])=>[id,String(v)])),
  "business.reply": operations.businessReply(), "business.managed": operations.businessReply(true),
  ...Object.fromEntries(Object.entries(engine).filter(([,v])=>typeof v==="string").map(([id,v])=>["engine."+id,String(v)])),
};

export type Capability={kind:"技能"|"规则"|"助手"|"手机流程"|"操作手册"|"工具"|"脚本";id:string;name:string;origin:string;
  rev?:string;status:string};
const digest=(s:string)=>new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0,10);
const clean=(v:unknown)=>typeof v==="string"?v.replace(/[\r\n\t]/g," ").slice(0,100):"";
const slug=(s:string)=>Array.from(s.trim().replace(/[^\p{L}\p{N}_-]/gu,"-").replace(/^-+|-+$/g,"")).slice(0,48).join("")||"skill";
// Never run a plugin or return a prompt, a filesystem path, or settings to the UI.
export function inventory(local:boolean,root=resolve(import.meta.dir,"../../.."),settings=process.env.LOOP_SETTINGS||
  join(process.env.HOME||process.env.USERPROFILE||homedir(),".loop","settings.json")){
  const rows:Capability[]=[],warnings=new Set<string>();
  const home=dirname(settings),repo=join(root,"skills");
  function folders(path:string){
    try{
      if(!existsSync(path))return [];
      if(lstatSync(path).isSymbolicLink())throw Error();
      return readdirSync(path,{withFileTypes:true}).filter(e=>!e.name.startsWith(".")&&!e.isSymbolicLink());
    }catch{warnings.add("部分目录无法读取或为符号链接");return []}
  }
  function file(path:string){
    try{
      if(!existsSync(path))return "";
      const st=lstatSync(path);
      if(!st.isFile()||st.size>4*1024*1024)throw Error();
      return readFileSync(path,"utf8");
    }catch{warnings.add("部分文件过大或不可读");return ""}
  }
  function json(path:string){
    try{return JSON.parse(file(path)||"{}")??{}}catch{warnings.add("部分配置无法解析");return {}}
  }
  const config=local?json(settings):{};
  const disabled=new Set<string>(Array.isArray(config.skills?.disabled)?config.skills.disabled:[]);
  function scan(path:string,prefix:string,origin:string,on=true,book=false){
    for(const e of folders(path)){
      if(!e.isDirectory()&&(!e.name.endsWith(".md")||e.name==="README.md"))continue;
      const id=prefix+(e.isDirectory()?e.name:e.name.slice(0,-3));
      const raw=file(e.isDirectory()?join(path,e.name,"SKILL.md"):join(path,e.name)).trimStart();
      if(!raw)continue;
      const end=raw.indexOf("\n---");
      if(!raw.startsWith("---")||end<0){warnings.add("部分说明缺少元数据");continue}
      const header=raw.slice(3,end);
      const title=header.match(book?/^title:\s*(.+)$/m:/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g,"");
      const runs=header.match(/^runs:\s*(.+)$/m)?.[1]?.trim();
      if(origin==="内置" && runs===id && prefix && !book)
        rows.push({kind:"手机流程",id,name:clean(title)||id,origin:prefix.slice(0,-1),rev:digest(raw),status:"仓库定义"});
      rows.push({kind:book?"操作手册":"技能",id,name:clean(title)||id,origin,rev:digest(raw.slice(end+4).trim()),
        status:book||!local?"仓库定义":!on?"插件已关闭":disabled.has(id)?"已关闭":warnings.has("部分配置无法解析")?"待核对":"已启用"});
    }
  }
  scan(join(repo,"ai"),"","内置");
  scan(join(repo,"general"),"","内置");
  for (const group of ["operations", "platforms", "execution", "learning", ...platforms.map(p=>p.id)]) {
    scan(join(repo,group),group+".","内置");
  }
  if(local){
    scan(join(home,"skills"),"user:","本机安装");
    for(const e of folders(join(home,"plugins"))){
      if(!e.isDirectory())continue;
      const dir=join(home,"plugins",e.name);
      const manifest=[join(dir,".claude-plugin","plugin.json"),join(dir,"plugin.json")].find(p=>existsSync(p));
      if(!manifest)continue;
      const plugin=slug(clean(json(manifest).name)||e.name);
      scan(join(dir,"skills"),"plugin:"+plugin+":","插件 · "+plugin,config.plugins?.[plugin]?.enabled===true);
    }
  }
  scan(join(repo,"playbooks"),"","仓库",true,true);
  for(const e of folders(repo).filter(e=>e.isDirectory()&&e.name!=="ai")){
    for(const item of folders(join(repo,e.name)).filter(e=>e.isFile()&&e.name.endsWith(".yaml"))){
      const raw=file(join(repo,e.name,item.name));
      const id=raw.match(/^id:\s*(.+)$/m)?.[1]?.trim();
      if(id)rows.push({kind:"手机流程",id,name:clean(raw.match(/^title:\s*(.+)$/m)?.[1])||id,origin:e.name,rev:digest(raw),status:"仓库定义"});
    }
  }
  for (const [id, text] of Object.entries(policies)) rows.push({kind:"规则", id, name:id, origin:"内置", status:"仓库定义", rev:digest(text)});
  for(const [id,name,rel] of [["social-operations","运营方法","agent/operations/social-operations.ts"],
      ["context","上下文选择","agent/planner/chat-context.ts"],["capabilities","工具分组与补载","agent/planner/capabilities.ts"],
      ["chat","对话指令","agent/planner/chat.ts"]]){
    const raw=file(join(root,rel));
    if(raw)rows.push({kind:"规则",id,name,origin:"内置",status:"仓库定义",rev:digest(raw)});
  }
  const guide=json(join(root,"agent/operations/xhs-guidance.json"));
  for(const k of keys)if(guide[k])rows.push({kind:"规则",id:"xhs.data."+k,name:"小红书 · "+titles[k],origin:"平台经验",status:"仓库定义",rev:digest(guide[k].hint)});
  for(const id of new Set([...Object.keys(loopTools({steps:[],changes:[]})),"use_skill","skill_file","load_capabilities","PureShowWidget","set_title","propose_action","goal_status","install_extension"]))
    rows.push({kind:"工具",id,name:id,origin:"内置",status:"按需提供"});
  return {rows,warnings:[...warnings]};
}
