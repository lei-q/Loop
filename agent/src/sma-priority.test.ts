import { expect, test } from "bun:test";
import { loopTools, type SmaMatch, type TurnContext } from "../skills/loop-tools";

const browse: SmaMatch = {
  id:"xhs/base/xhs_ces_nurturing", app:"com.xingin.xhs", title:"限时浏览",
  ready:true, needs:["run_seconds"], gates:[], runSeconds:60,
};
const native = {goal:"小红书浏览60秒",account:"a1"};
const input = {script:browse.id,account:"a1",params:{run_seconds:60}};
function simulate(ctx:TurnContext={}, scripts:unknown[]=[], receipt:unknown={ok:true,status:"queued"}, ready=true) {
  const calls:[string,unknown][]=[];
  const tools = loopTools({steps:[],changes:[]},async (name,args)=>{
    calls.push([name,args]);
    if(name==="sma_search") return {scripts};
    if(name==="sma_describe") return {...browse,ready,kind:"browse",label:browse.title};
    if(name==="run_sma") return receipt;
    return {ok:true,errandId:"e"};
  },undefined,{quote:native.goal,threadId:"t",smaEnabled:true,...ctx});
  return {
    calls, names:()=>calls.map(([n])=>n),
    run:()=>tools.run_sma.execute!(input,{} as never),
    phone:(gap?:string)=>tools.phone_task.execute!({...native,smaGap:gap},{} as never),
    skill:(skill:string)=>tools.run_skill.execute!({skill},{} as never),
  };
}
test("无匹配时自动查询平台目录再交给手机，不传原话给搜索",async()=>{
  const t=simulate();
  await t.phone();
  expect(t.calls[0]).toEqual(["sma_search",{platform:"xhs"}]);
  expect(t.names()).toEqual(["sma_search","phone_task"]);
});
test("有候选时先核对，说明缺口后继续，复用本轮目录",async()=>{
  const t=simulate({},[{id:"other",title:"发布"}]);
  await t.phone();
  expect(t.names()).toEqual(["sma_search"]);
  await t.phone("只有发布脚本，无法浏览");
  expect(t.names()).toEqual(["sma_search","phone_task"]);
  expect(t.calls[1][1]).not.toHaveProperty("smaGap");
});
test("插件明确未就绪可换方式，丢失提交回执不能重复操作",async()=>{
  for(const [receipt,allow] of [[{needs_setup:true,error:"未安装"},true],[{error:"丢失回执"},false],[{ok:true,status:"queued"},false]] as const) {
    const t=simulate({sma:browse},[],receipt);
    await t.run();
    await t.phone();
    expect(t.names()).toEqual(["sma_describe","run_sma",...(allow?["phone_task"]:[])]);
  }
});
test("停用或用户指定不用 SMA 时不查询插件",async()=>{
  for(const ctx of [{smaEnabled:false},{quote:"不用 SMA，在小红书浏览60秒",sma:browse},{sma:{...browse,ready:false}}]) {
    const t=simulate(ctx);
    await t.phone();
    expect(t.names()).toEqual(["phone_task"]);
  }
});
test("不从 run_skill 复活旧技能，重复任务不降级成一次性操作",async()=>{
  const t=simulate({sma:{...browse,repeating:true}});
  for(const name of ["morning_check","publish","reply_comments","warmup"]) await t.skill("xhs."+name);
  await t.phone("尝试只跑一次");
  expect(t.names()).toEqual([]);
});

test("参数校验失败给出可修正回执，不锁死下一次最小参数登记",async()=>{
  let attempt=0;
  const calls:[string,unknown][]=[];
  const tools = loopTools({steps:[],changes:[]},async (name,args)=>{
    calls.push([name,args]);
    if(name==="sma_describe") return {...browse,kind:"nurture",label:browse.title};
    if(name==="run_sma") return ++attempt===1 ? {error:"养号参数有误"} : {ok:true,status:"queued"};
    return {ok:true};
  },undefined,{quote:native.goal,threadId:"t",smaEnabled:true,sma:browse});
  const first=await tools.run_sma.execute!({...input,params:{...input.params,score_threshold:60}},{} as never);
  expect(first).toMatchObject({error:"养号参数有误",executed:false,recoverable:true,code:"INVALID_PARAMS"});
  const second=await tools.run_sma.execute!(input,{} as never);
  expect(second).toMatchObject({ok:true,status:"queued"});
  expect(calls.map(x=>x[0])).toEqual(["sma_describe","run_sma","sma_describe","run_sma"]);
});

test("未就绪的入口不阻断已授权的手机路径，登记前也要复查",async()=>{
  const t=simulate({},[{...browse,ready:false}],undefined,false);
  expect(await t.run()).toMatchObject({code:"SMA_UNAVAILABLE",executed:false});
  await t.phone();
  expect(t.names()).toEqual(["sma_describe","sma_search","phone_task"]);
  const fallback=simulate({},[{...browse,ready:false}]);
  await fallback.phone();
  expect(fallback.names()).toEqual(["sma_search","phone_task"]);
});
test("回执提及缺少参数但未明确拒绝时仍禁止重复提交或换路",async()=>{
  const t=simulate({sma:browse},[],{error:"提交后缺少结果参数，状态待核实"});
  await t.run();
  expect(await t.run()).toMatchObject({error:expect.stringContaining("勿重复登记")});
  await t.phone();
  expect(t.names()).toEqual(["sma_describe","run_sma"]);
});

test("同类应用的其他安装包不应阻断目标应用",async()=>{
  const t=simulate({},[{id:"other",app:"com.other",ready:true}]);
  await t.phone();
  expect(t.names()).toEqual(["sma_search","phone_task"]);
});
