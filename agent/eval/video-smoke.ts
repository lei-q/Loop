/** Real, local Codex app-server and MotionHarness, scripted Responses API.
 * bun eval/video-smoke.ts <LOOP managed codex executable> [--sfx] */
import { mkdtemp, mkdir, stat, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { runComputerTask, type ComputerEvent } from "../computer/codex/task";
import { LOCAL_MODEL_URL } from "../models/router";
import { setHostWriter, takeHostReply } from "../src/host";
import { strict as assert } from "node:assert";

const executable = process.argv[2];
if (!executable || !(await stat(executable)).isFile()) throw Error("请传入 LOOP 托管的 Codex 路径");
const dir = resolve(import.meta.dir,"../dist");
await mkdir(dir, { recursive:true });
const root = await mkdtemp(join(dir, "video-smoke-"));
const workdir = join(root,"work");
await mkdir(workdir);
  const sfxDir = process.argv.includes("--sfx") ? resolve(import.meta.dir,"../../skills/conversation/execution/shouzhuo-sfx") : undefined;
if (sfxDir) {
  await writeFile(join(workdir,"actions.json"), JSON.stringify({duration_sec:3, actions:[
    {action:"soft_click",at_sec:0.5}, {action:"match_cut",at_sec:2,duration_sec:0.45},
  ]}));
}
const home = join(root,"home");
const target = new URL(LOCAL_MODEL_URL);
let calls = 0, sawTool = false, sawReceipt = false, sawGuide = false;
let sawSfx = false;
let fixtureCommand = "";
// This isolated test has no desktop approval UI. Only simulate "once" for
// the exact command sent by the scripted response, never for another request.
setHostWriter(line => {
  const {id,method,params} = JSON.parse(line);
  const p = params.params;
  const fixture = !!fixtureCommand && method === "computer_approval" && params.taskId === "video-smoke"
    && p?.cwd === workdir && p.itemId === "call_3" && p.commandActions?.length === 1
    && p.commandActions[0].command === fixtureCommand;
  takeHostReply({id,result:{decision:fixture ? "once" : "decline"}});
});
const events: ComputerEvent[] = [];
const board = {format:"landscape",accent:"#68ecd4",scenes:[
  {title:"LOOP",detail:"从分镜到成片",seconds:2,style:"orbit"},
  {title:"逐帧核验",detail:"MotionHarness • 24 fps",seconds:1,style:"bars"},
]};
const server = Bun.serve({
  hostname:"127.0.0.1", port:Number(target.port), reusePort:false,
  async fetch(req) {
    if (!req.url.endsWith("/responses") || req.method !== "POST") return new Response(null,{status:404});
    const body = await req.json() as any;
    calls++;
    sawTool ||= body.tools?.some((x:any)=>x.name==="render_motion");
    sawReceipt ||= JSON.stringify(body.input).includes("output.mp4");
    sawGuide ||= JSON.stringify(body.input).includes("mh-author");
    if (calls===1) sawSfx = JSON.stringify(body).includes("render_sfx.py");
    // Run the bundled script through Codex in its task sandbox, just as for
    // custom edits. Only use the fixed fixture and the host renderer receipt.
    const visual = events.map(e => (e.payload as any)?.video?.path).find(Boolean);
    const quote = (s:string) => "'" + s.replaceAll("'",process.platform==="win32" ? "''" : "'\\''") + "'";
    if (calls === 3 && sfxDir && visual) {
      fixtureCommand = [process.platform==="win32" ? "python" : "python3","-B -X utf8",quote(join(sfxDir,"scripts/render_sfx.py")),
        "actions.json --out sfx.wav --video",quote(visual),"--out-video output.mp4"].join(" ");
    }
    const item = calls === 1
      ? {type:"function_call",id:"fc_1",call_id:"call_1",name:"motion_guide",arguments:JSON.stringify({topic:"author",page:1}),status:"completed"}
      : calls === 2
      ? {type:"function_call",id:"fc_2",call_id:"call_2",name:"render_motion",arguments:JSON.stringify(board),status:"completed"}
      : calls === 3 && fixtureCommand
      ? {type:"function_call",id:"fc_3",call_id:"call_3",name:"exec_command",status:"completed",arguments:JSON.stringify({
          cmd:fixtureCommand,yield_time_ms:30000,
        })}
      : {type:"message",id:"msg_1",role:"assistant",status:"completed",content:[{type:"output_text",text:"已完成本地分镜渲染。",annotations:[]}]};
    const response = {id:"resp_"+calls,object:"response",model:body.model,output:[item],status:"completed"};
    const stream = [
      {type:"response.created",response:{ ...response,output:[],status:"in_progress" }},
      {type:"response.output_item.added",output_index:0,item},
      {type:"response.output_item.done",output_index:0,item},
      {type:"response.completed",response},
    ].map(o=>"event: "+o.type+"\ndata: "+JSON.stringify(o)+"\n\n").join("");
    return new Response(stream,{ headers:{"Content-Type":"text/event-stream"} });
  },
});
try {
  await runComputerTask({executable,workdir,taskId:"video-smoke",localLlama:true,webResearch:false,
    model:"gpt-5",goal:sfxDir ? "制作3秒动效并配音效" : "制作3秒无声动效",video:true,sfxDir,baseUrl:LOCAL_MODEL_URL,apiKey:"test-only"},
    e=>{ if (["step","started","finished"].includes(e.kind)) {events.push(e); console.log(e.kind,e.payload);} },
    {CODEX_HOME:home});
  const end = events.at(-1)?.payload as any;
  assert.equal(end?.status,"done");
  assert.ok(sawTool && sawReceipt && sawGuide);
  assert.equal(end.video.seconds,3);
  assert.equal(end.video.width,1920);
  assert.equal(end.video.hasAudio,!!sfxDir);
  if (sfxDir) {
    assert.ok(sawSfx);
    assert.equal(end.video.path,join(workdir,"output.mp4"));
    const score = await Bun.file(join(workdir,"sfx.cues.json")).json();
    assert.deepEqual(score.cues.map((c:any)=>c.status),["rendered","rendered"]);
    assert.ok((await stat(join(workdir,"sfx.wav"))).size>44);
  }
  assert.ok((await stat(end.video.path)).size>0);
  assert.ok((await stat(join(end.video.project,"src","scene.js"))).isFile());
  console.log("Codex → MotionHarness → MP4 OK");
  // The next model response claims success without calling a tool. No stale
  // file from the previous turn may make this a successful delivery.
  await runComputerTask({executable,workdir,taskId:"no-video",localLlama:true,webResearch:false,
    model:"gpt-5",goal:"再做一版",video:true,baseUrl:LOCAL_MODEL_URL,apiKey:"test-only"},
    e=>{ if (e.kind==="finished") events.push(e); }, {CODEX_HOME:home});
  const second = events.at(-1)!;
  assert.equal(second.taskId,"no-video");
  assert.equal((second.payload as any).status,"failed");
  assert.match((second.payload as any).error,/output\.mp4/);
  console.log("Missing output correctly rejected");
} finally { server.stop(true); }
process.exit(0);
