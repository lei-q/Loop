import {changeWork} from "./work";
import {SkillLibrary} from "./skill-library";
import {DiagnosticHub} from "./diagnostic-hub";
import {publicAssets} from "./assets";
import {PromptStore} from "./prompt-store";
import { lensApi,localRuns,usageByCapability } from "./lens-api";
import { lensFiles } from "../../../shared/lens";
import {summary} from "./reports";
import { cloudReport } from "./cloud";
import { Database } from "bun:sqlite";
import { join,resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { dataset, demo, demoEvidence, demoStrategies, fresh, recordExport, update } from "./store";
import { current, type Store } from "./domain";
import { available, collect } from "./inbox";
import { inventory } from "./inventory";
import { phoneKnowledge } from "./phone-knowledge";
import { assessments } from "./life";

const dir=import.meta.dir;
const engine=new Bun.CryptoHasher("sha256").update(await Bun.file(join(dir,"../../operations/xhs-data.ts")).text()).digest("hex").slice(0,12);
const folder=resolve(process.env.LOOP_CONSOLE_DIR||join(dir,"../../../output/loop-console"));
const built=await Bun.build({entrypoints:[join(dir,"ui.tsx")],target:"browser",minify:true,define:{"process.env.NODE_ENV":'"production"'}});
if(!built.success)throw new AggregateError(built.logs);
const js=await built.outputs[0].text();
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LOOP 调试台</title><link rel="stylesheet" href="/ui.css"><div id="app"></div><script type="module" src="/ui.js"></script></html>';
const port=Number(process.env.LOOP_CONSOLE_PORT||17321);
const origin="http://127.0.0.1:"+port;
const headers={"Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"};
function reply(body:unknown,status=200){return Response.json(body,{headers,status});}
const launcher = process.env.LOOP_OPEN_SKILLS === "1" ? "/#skills" :
  process.env.LOOP_OPEN_DIAGNOSTICS === "1" ? "/#devices" :
  process.env.LOOP_OPEN_CONSOLE === "1" ? "/" : "";
const instance = new Bun.CryptoHasher("sha256").update(folder).update(dir).update(js).digest("hex");
function openConsole(){
  if (!launcher || process.platform !== "win32") return;
  try {
    Bun.spawn(["explorer.exe",origin+launcher],{stdout:"ignore",stderr:"ignore"}).unref();
  } catch {
    console.log("请在浏览器中打开 "+origin+launcher);
  }
}

// Claim the port before opening the workspace. A second launch must not run
// migrations or clear a live capture owned by the first process.
try {
  bind();
} catch (error) {
  if ((error as {code?:string}).code !== "EADDRINUSE") throw error;
  let running: Response | undefined;
  try {
    running = await fetch(origin+"/",{redirect:"error",signal:AbortSignal.timeout(1800)});
  } catch { /* Another process owns the port but cannot be identified. */ }
  if (running?.ok && running.headers.get("X-Loop-Console") === instance) {
    console.log("LOOP 调试台已在运行，直接打开 "+origin+(launcher||"/"));
    openConsole();
    process.exit(0);
  }
  console.error("端口 "+port+" 已被占用。若已打开旧版 LOOP 调试台，请在原窗口按 Ctrl+C，再重新启动。");
  console.error("若其他程序正在使用此端口，可通过 LOOP_CONSOLE_PORT 指定其他本机端口。");
  process.exit(1);
}
mkdirSync(folder,{recursive:true});
const hub=new DiagnosticHub(folder);
const library=new SkillLibrary(folder,undefined,hub.db);
const checkSkills=()=>library.due().catch(()=>console.warn("技能来源检查未完成，请在技能管理中重试"));
void checkSkills();
setInterval(checkSkills,3600000).unref();
const db=new Database(join(folder,"local.sqlite"));
const prompts=new PromptStore(db);
db.exec("PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS workspace (name TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL)");
const read=db.query<{revision:number,body:string},[string]>("SELECT revision,body FROM workspace WHERE name=?");
const save=db.query("INSERT INTO workspace VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET revision=excluded.revision,body=excluded.body");
for(const name of ["demo","local"]) if(!read.get(name))save.run(name,0,JSON.stringify(name==="demo"?demo(engine):fresh(engine)));
const fixture=read.get("demo")!;
const examples=JSON.parse(fixture.body) as Store;
if(!examples.demoEvidence||!examples.demoStrategies){
  demoEvidence(examples);demoStrategies(examples,engine);
  save.run("demo",fixture.revision+1,JSON.stringify(examples));
}

function bind(){
return Bun.serve({port,hostname:"127.0.0.1",maxRequestBodySize:4*1024*1024,
  async fetch(req, server){
    const url=new URL(req.url);
    if(req.headers.get("host")!==url.host || url.origin!==origin || !["same-origin","none",null].includes(req.headers.get("sec-fetch-site")))return reply({},403);
    const path=url.pathname;
    if(req.method==="GET"){
      if(path==="/")return new Response(html,{headers:{...headers,"X-Loop-Console":instance,"Content-Type":"text/html; charset=utf-8"}});
      if(path==="/ui.css")return new Response(Bun.file(join(dir,"ui.css")),{headers});
      if(path==="/ui.js")return new Response(js,{headers:{...headers,"Content-Type":"text/javascript; charset=utf-8"}});
    }
    if(path!=="/api" || req.method!=="POST" || req.headers.get("origin")!==origin || req.headers.get("content-type")!=="application/json")return reply({},403);
    try{
      const {space,revision,action,exportName,poll,inventory:list,report,assets,prompt,lens,diagnostic,tracing,skills}=await req.json();
      if (space === "cloud" && report === true) return reply(await cloudReport(action));
      if(space!=="demo" && space!=="local")return reply({},400);
      if(skills){
        if(space==="demo"&&["read","list","attachment"].includes(skills.op))return reply(library.browse(skills));
        if(space!=="local")return reply({error:"请切换到本地工作区"},403);
        server.timeout(req,0);
        return reply(await library.act(skills));
      }
      if(tracing){
        if(space!=="local")return reply({error:"请切换到本地工作区"},403);
        server.timeout(req,0);return reply(await hub.trace(tracing));
      }
      if(diagnostic){
        if(space!=="local")return reply({error:"请切换到本地工作区"},403);
        server.timeout(req,0);
        return reply(await hub.act(diagnostic));
      }
      if(lens){
        server.timeout(req,0);
        return reply(await lensApi(space==="demo",lens));
      }
      if(assets===true)return reply(space==="local"?prompts.list():publicAssets());
      if(prompt) {
        if(space!=="local")return reply({error:"示例不能修改本机提示词"},403);
        if(prompt.op==="save")return reply(prompts.save(prompt.change));
        if(prompt.op==="history")return reply(prompts.history(prompt.id));
        if(prompt.op==="verify" && Number.isSafeInteger(prompt.no))return reply(prompts.verify(prompt.no,localRuns()));
        return reply({error:"无效的提示词操作"},400);
      }
      if(report===true)return space==="local"?reply(await summary()):reply({},400);
      if(list==="phone")return reply(phoneKnowledge(space==="local"));
      if(list===true)return reply({...inventory(space==="local"),usage:space==="local"?usageByCapability(localRuns()):{}});
      const row=read.get(space)!;
      const state=JSON.parse(row.body) as Store;
      if((action || exportName) && row.revision!==revision)return reply({error:"数据已变化，请刷新后重试"},409);
      let file:string|undefined;
      if(exportName){
        if(exportName==="guide"){
          if(assessments(state).blocked.length)throw Error("仍有入口冲突标注，请在策略管理中先裁决");
          return reply({file:JSON.stringify(current(state),null,2)+"\n"});
        }
        if(exportName!=="train" && exportName!=="validation" && exportName!=="regression")return reply({},400);
        if(space==="demo" && exportName!=="regression")throw Error("示例不能用于训练");
        const lines=exportName==="regression"?dataset(state,exportName):recordExport(state,exportName,revision);
        if(!lines.length)throw Error("此集合暂无符合条件的样本");
        file=lines.map(x=>JSON.stringify(x)).join("\n")+"\n";
        if(exportName==="regression")return reply({file});
      }
      let changed=false;
      if(action?.type==="work"){
        await changeWork(state,action,async id=>{
          const detail=await lensApi(space==="demo",{op:"show",id});
          if(!("run" in detail)||!detail.run)throw Error("记录不可用");
          return detail;
        },()=>({assets:publicAssets(),rows:space==="local"?library.list():library.browse({op:"list"}).rows!}));
      }else if(action?.type==="feed"){
        if(space!=="local" || !["start","week","pause"].includes(action.mode))return reply({},400);
        collect(state,action.mode);
      }else if(poll && !action && space==="local" && state.feed?.enabled){
        if(revision!==row.revision)return reply({error:"其他窗口已更新，请刷新后继续"},409);
        const seq=state.feed.seq;
        const traceThrough=state.feed.traceThrough;
        collect(state,"poll");
        changed=seq!==state.feed.seq||traceThrough!==state.feed.traceThrough;
        if(!changed)return reply({unchanged:true});
      }else if(action && !file)update(state,action,engine);
      if(action || file || changed){
        const result=db.query("UPDATE workspace SET body=?,revision=revision+1 WHERE name=? AND revision=?")
          .run(JSON.stringify(state),space,row.revision);
        if(!result.changes)return reply({error:"数据已变化，请刷新后重试"},409);
      }
      return reply({state,engine,revision:row.revision+Number(!!action||!!file||changed),file,available:available()});
    }catch(e){return reply({error:e instanceof Error?e.message:"无法完成操作"},400);}
  }});
}
setInterval(() => {
  try { lensFiles(); } catch { /* The local diagnostics directory can go offline. */ }
}, 60_000).unref();
console.log("LOOP 调试台  "+origin+"  ·  Loop Lens  "+origin+"/#lens  ·  测试设备  "+origin+"/#devices");
if (launcher) console.log("请保留此窗口。按 Ctrl+C 停止调试台。");
openConsole();
