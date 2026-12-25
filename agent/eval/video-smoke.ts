/** Real, local Codex app-server and MotionHarness, scripted Responses API.
 * bun eval/video-smoke.ts <LOOP managed codex executable> */
import { mkdtemp, mkdir, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { runComputerTask, type ComputerEvent } from "../computer/codex/task";
import { LOCAL_MODEL_URL } from "../models/router";
import { strict as assert } from "node:assert";

const executable = process.argv[2];
if (!executable || !(await stat(executable)).isFile()) throw Error("请传入 LOOP 托管的 Codex 路径");
const dir = resolve(import.meta.dir,"../dist");
await mkdir(dir, { recursive:true });
const root = await mkdtemp(join(dir, "video-smoke-"));
const workdir = join(root,"work");
await mkdir(workdir);
const home = join(root,"home");
const target = new URL(LOCAL_MODEL_URL);
let calls = 0, sawTool = false, sawReceipt = false, sawGuide = false;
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
    const item = calls === 1
      ? {type:"function_call",id:"fc_1",call_id:"call_1",name:"motion_guide",arguments:JSON.stringify({topic:"author",page:1}),status:"completed"}
      : calls === 2
      ? {type:"function_call",id:"fc_2",call_id:"call_2",name:"render_motion",arguments:JSON.stringify(board),status:"completed"}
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
    model:"gpt-5",goal:"制作3秒无声动效",video:true,baseUrl:LOCAL_MODEL_URL,apiKey:"test-only"},
    e=>{ if (["step","started","finished"].includes(e.kind)) {events.push(e); console.log(e.kind,e.payload);} },
    {CODEX_HOME:home});
  const end = events.at(-1)?.payload as any;
  assert.equal(end?.status,"done");
  assert.ok(sawTool && sawReceipt && sawGuide);
  assert.equal(end.video.seconds,3);
  assert.equal(end.video.width,1920);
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
