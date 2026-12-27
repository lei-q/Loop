import { expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inventory, mediaTools, videoRequest } from "../computer/capabilities";
import { checkExport, exportStamp, parseBoard, renderMotion, sceneSource } from "../computer/codex/motion";
import { codexThreadStartParams, deliveredFiles } from "../computer/codex/task";
import { codexProviderConfig } from "../computer/codex/app-server";
import { loopTools } from "../skills/loop-tools";
import { chatPi, contextLines, type ChatRequest } from "../planner/chat";
import { skillCoordination } from "../skills/skill-coordination";
import { assemble } from "../prompts/assemble";

const video = { id:"conversation.execution.video-production", name:"视频制作", description:"交付成片" };
const improve = { id:"conversation.learning.skill-improvement", name:"改进", description:"改进方法" };
const req = (...lines: string[]): ChatRequest => ({
  threadId: "A", messages: lines.map(text => ({role:"user",text})), context:"", skills:[], accounts:[],
  skillCatalog:[video, improve],
});
const names = (r: ChatRequest) => skillCoordination(r).map(s => s.id);

test("任务清单和编号委托加载进度工具，单个问题不主动拆解", () => {
  for (const pi of [true, false]) {
    for (const text of ["整理待办清单", "列一个 to do", "1. 收集素材\n2. 整理选题\n3. 写初稿"]) {
      const policy = assemble(req(text), "full", pi);
      expect(policy.groups.has("plan")).toBe(true);
      expect(policy.system).toContain("有结果才标 done");
    }
    expect(assemble(req("这篇标题怎么样"), "full", pi).groups.has("plan")).toBe(false);
  }
});
const board = {format:"square", accent:"#00ccee", scenes:[{title:"LOOP", detail:"试验", style:"orbit", seconds:2}]};

test("电脑任务只收集交付目录中的普通文件",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"loop-delivery-"));
  try {
    await writeFile(join(dir,"报告.md"),"正文");
    await writeFile(join(dir,".cache"),"进度");
    expect(await deliveredFiles(dir)).toEqual([join(dir,"报告.md")]);
    expect(await deliveredFiles(join(dir,"missing"))).toEqual([]);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test("视频制作仅在需要成片时提示，手选、补充要求和禁用状态互不污染", () => {
  for (const text of ["制作视频", "做一条抖音视频\n要竖屏","把它做成动画","导出成片","剪个短片","给这段视频加转场音效","给 demo.mp4 配点击音效"]) {
    expect(names(req(text))).toContain("video-production");
  }
  for (const text of ["先写个视频脚本","给我视频制作教程","先讨论分镜","能不能制作视频？","如何制作视频","看看这个【关联资料，制作视频","视频怎么配音效","只分析视频适合配什么音效","视频不加音效","加点转场音效"]) {
    expect(names(req(text))).not.toContain("video-production");
  }
  expect(names(req("做个视频","按这个继续"))).toContain("video-production");
  expect(names(req("做个视频","加点转场音效"))).toContain("video-production");
  expect(names({...req("制作视频"),skillCatalog:[]})).not.toContain("video-production");
  expect(names({...req("继续"),aiSkills:[{...video,instructions:"制作步骤",tools:[]}]})).toContain("video-production");
  expect(videoRequest("先做素材摸底，不产出成片，生成带时间戳的转写稿")).toBe(false);
  expect(videoRequest("只做只读调研和新建文字稿，不导出成片")).toBe(false);
  expect(videoRequest("制作视频脚本")).toBe(false);
});

test("改稿回执留在本话题事实中，不将旧内容当作系统提示", () => {
  const r = {...req("把字幕换成白色"), latestComputer:{id:"c",goal:"私有主题",status:"done",at:1,
    video:{path:"file.mp4",project:"my-project",seconds:2,width:720,height:720}}};
  expect(names(r)).toContain("video-production");
  expect(contextLines(r).join("")).toContain("my-project");
  for (const pi of [true,false]) expect(assemble(r,"full",pi).system).not.toContain("私有主题");
  expect(contextLines(req("继续")).join("")).not.toContain("my-project");
});

test("重复反馈触发改进建议，普通任务、自动唤醒与停用技能不触发", () => {
  const r=req("这个问题每次都出现，复盘一下");
  expect(names(r)).toContain("feedback-review");
  expect(names({...r,wake:{depth:1,last:true}})).not.toContain("feedback-review");
  expect(names({...r,skillCatalog:[video]})).not.toContain("feedback-review");
  expect(names(req("做视频"))).not.toContain("feedback-review");
});

test("探测失败时不宣称就绪，不返回路径或凭据", async () => {
  const x=await inventory(async()=>({installed:true,configured:false,apiKey:"private-key"}),mediaTools(""));
  expect(x.codex).toBe("unconfigured");
  expect(x.media.every(m=>m.status==="missing")).toBe(true);
  expect(JSON.stringify(x)).not.toContain("private-key");
  const y=await inventory(async()=>{throw Error("private")},{mh:{bin:"/missing/loop-tool",prefix:[]}});
  expect(y.codex).toBe("unknown");
  expect(y.media[0].status).toBe("probe_failed");
  expect(JSON.stringify(y)).not.toContain("loop-tool");
});

test("只有明确的可写视频任务注册分镜工具，保留原沙箱和联网约束", () => {
  const cfg=codexProviderConfig({id:"loop",model:"m",apiKey:"unused",baseUrl:"https://example.org"});
  const task={model:"m",workdir:"example",webResearch:false};
  for (const request of [task,{...task,video:true,readOnly:true}]) {
    expect(codexThreadStartParams(request,cfg,true).dynamicTools).toBeUndefined();
  }
  expect(codexThreadStartParams({...task,video:true},cfg,false).dynamicTools).toBeUndefined();
  const start=codexThreadStartParams({...task,video:true},cfg,true);
  expect(start.dynamicTools?.map(t=>t.name)).toEqual(["render_motion","motion_guide"]);
  expect(start.sandbox).toBe("workspace-write");
  expect(start.config.network_access).toBe(false);
  expect(start.approvalPolicy).toBe("on-request");
});

test("内置音效只用于启用技能的可写视频任务，不依赖 MotionHarness", () => {
  const cfg=codexProviderConfig({id:"loop",model:"m",apiKey:"unused",baseUrl:"https://example.org"});
  const task={model:"m",workdir:"example",webResearch:false,sfxDir:join(tmpdir(),"技能 目录","shouzhuo-sfx")};
  for (const motion of [false,true]) {
    for (const request of [task,{...task,video:true,readOnly:true},{...task,video:true,sfxDir:null}]) {
      expect(codexThreadStartParams(request,cfg,motion).developerInstructions).not.toContain("Shouzhuo SFX");
    }
    const start=codexThreadStartParams({...task,video:true},cfg,motion);
    expect(start.developerInstructions).toContain(JSON.stringify(task.sfxDir));
    expect(start.developerInstructions).toContain("render_sfx.py");
    expect(start.developerInstructions).toContain("无声");
    expect(start.config.network_access).toBeFalse();
  }
});

test("分镜限制数据类型、总时长、配色和可写范围，取消时不渲染", async () => {
  const s=board.scenes[0];
  for (const b of [{...board,project:"."},{...board,accent:"url(x)"},{...board,scenes:[]},
      {...board,scenes:[{...s,url:"file.txt"}]},{...board,scenes:Array(7).fill({...s,seconds:20})}]) {
    expect(()=>parseBoard(b)).toThrow();
  }
  expect(parseBoard(JSON.stringify(board)).duration).toBe(2);
  const safe=parseBoard({...board,scenes:[{...s,title:"</script>"}]}).data;
  expect(sceneSource(safe)).not.toContain("</script>");
  const tool={bin:"unavailable",prefix:[]};
  await expect(renderMotion(board,{mh:tool,ffmpeg:tool,ffprobe:tool},".",AbortSignal.abort(Error("stop")))).rejects.toThrow("stop");
});

test("空目录和遗留的同名文件都不能作为成片回执", async () => {
  const dir=await mkdtemp(join(tmpdir(),"loop-export-test-"));
  try {
    const check=(before:string)=>checkExport(dir,before,{},new AbortController().signal);
    await expect(check("")).rejects.toThrow("本次");
    await writeFile(join(dir,"output.mp4"),"old");
    await expect(check(await exportStamp(dir))).rejects.toThrow("本次");
    await expect(check("")).rejects.toThrow("核验工具");
  } finally {await rm(dir,{recursive:true,force:true});}
});

test("单主对话读取视频技能，重复调用只交办一次，不启动手机或发布", async () => {
  const core=createFauxCore({});
  const calls: unknown[]=[];
  const r=req("做条视频");
  const call=(name:string,args:Record<string,string>)=>fauxAssistantMessage([fauxToolCall(name,args)],{stopReason:"toolUse"});
  const goal="做一条3秒视频";
  core.setResponses([call("use_skill",{id:video.id}),call("computer_task",{goal}),call("computer_task",{goal}),fauxAssistantMessage("已提交")]);
  const result=await chatPi({} as never,r,"chat",async(name,args)=>{
    calls.push([name,args]);
    return name==="skill"?{instructions:"提交视频制作任务",tools:[]}:{computerTaskId:"c",status:"queued"};
  },undefined,{model:core.getModel(),api:{stream:core.stream,streamSimple:core.streamSimple},apiKey:"k",
    route:{model:"mock",price:{input:1,cachedInput:0,output:1}}} as never);
  expect(calls).toMatchObject([["skill",{id:video.id}],["computer_task",{goal,video:true,_thread:"A"}]]);
  if (!("trace" in result)) throw Error("no trace");
  expect(result.trace.patches.flow.initialTools).toContain("inspect_capabilities");
  const tools=loopTools({steps:[],changes:[]},async()=>{throw Error("unexpected");});
  expect(await tools.computer_task.execute!({goal,video:true,readOnly:true},{} as never)).toMatchObject({error:"只读任务不能导出成片"});
});
