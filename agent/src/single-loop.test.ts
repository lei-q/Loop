import { expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { handlers } from "./main";
import { assemble, skillCatalogText } from "../prompts/assemble";
import { contextMode } from "../planner/chat-context";
import { chatPi, checkAction, contextLines, wakeTools, type ChatRequest } from "../planner/chat";
import { traceTurn } from "../planner/skill-trace";
import { loopTools } from "../skills/loop-tools";
import { decisionMaking, executionScope } from "../../shared/decision-making";
import { ERRAND_SYSTEM, ERRAND_SYSTEM_PI } from "../prompts/phone";

const phonePolicy = "仅供手机执行的详细操作策略";
const method = { id: "conversation.operations.ongoing-operations", name: "持续经营", description: "持续经营复查" };
const req = (text: string): ChatRequest => ({
  messages: [{role:"user", text}], context:"", skills:[], accounts:[], phonePolicy, skillCatalog:[method],
});

test("only one chat entry and no agent dispatch or legacy privilege elevation", async () => {
  const rpc = handlers({} as never);
  expect(Object.keys(rpc)).not.toContain("agent_delegate");
  await expect(rpc.chat({ ...req("你好"), agent:{id:"research"} })).rejects.toThrow("旧版角色");
  expect(Object.keys(loopTools({steps:[],changes:[]})).filter(n=>n.startsWith("delegate"))).toEqual([]);
});

test("both transports share one core and load phone instructions at the point of use", () => {
  for (const pi of [true,false]) {
    for (const question of ["你好", "这个号现在数据怎么样", "帮我写一篇早餐笔记", "把这三种方案按成本排序"]) {
      const r = req(question);
      const policy = assemble(r,contextMode(r),pi,skillCatalogText(r.skillCatalog!));
      expect(policy.system.split(decisionMaking)).toHaveLength(2);
      expect(policy.system).not.toContain(phonePolicy);
      expect(policy.system.includes("最后只输出一个 JSON 对象")).toBe(!pi);
      expect(policy.extra()).toContain(phonePolicy);
      expect(policy.extra()).not.toContain(decisionMaking);
    }
    const r = req("打开微信，发给小王");
    const policy = assemble(r, contextMode(r),pi);
    expect(policy.system).toContain(phonePolicy);
    expect(policy.extra()).not.toContain(phonePolicy);
    const picked = {...r, aiSkills:[{id:"conversation.execution.phone-execution", name:"手机操作", instructions:phonePolicy,tools:[]}]};
    expect(assemble(picked,"full",pi).system.split(phonePolicy)).toHaveLength(2);
  }
  for (const prompt of [ERRAND_SYSTEM, ERRAND_SYSTEM_PI]) expect(prompt).toContain(executionScope);
});

test("one expansion restores missing phone tools once, preserves receipt evidence, and never delegates", async () => {
  const core=createFauxCore({});
  const r = req("把这三种方案按成本排序");
  const call = () => fauxAssistantMessage([fauxToolCall("load_capabilities",{})], {stopReason:"toolUse"});
  core.setResponses([call(),call(),fauxAssistantMessage("交付")]);
  const result=await chatPi({} as never,r,"chat",async()=>{throw Error("unexpected")},undefined,{
    model:core.getModel(),api:{stream:core.stream,streamSimple:core.streamSimple},
    apiKey:"k",route:{model:"mock",price:{input:1,cachedInput:0,output:1}},
  } as never);
  if (!("trace" in result)) throw Error("missing trace");
  const flow=result.trace.patches.flow;
  expect(flow.initialTools).not.toContain("phone_task");
  expect(flow.initialTools).toContain("load_capabilities");
  expect(flow.initialTools?.some(k=>k.startsWith("delegate"))).toBe(false);
  expect(flow.steps.filter(s=>s.id==="conversation.execution.phone-execution")).toHaveLength(1);
  expect(flow.steps.find(s=>s.id==="conversation.execution.phone-execution")).toMatchObject({phase:"expanded",chars:phonePolicy.length});
  expect(JSON.stringify(flow)).not.toContain(phonePolicy);
  expect("delegations" in result).toBe(false);
});

test("ongoing method is discoverable, disabled methods stay absent, tool evidence is versioned", () => {
  const r = req("今后持续运营这个账号，每周复盘");
  const policy = assemble(r,"full",true,skillCatalogText(r.skillCatalog!));
  expect(policy.system).toContain("operatingPlan");
  expect(assemble({...r,skillCatalog:[]},"full",true).system).not.toContain(method.id);
  const trace=traceTurn(r,"full",policy);
  trace.record("use_skill",{id:method.id},{instructions:"私有技能正文"},false);
  const flow=trace.finish(["use_skill"],true);
  expect(flow.steps.find(s=>s.id===method.id)).toMatchObject({status:"loaded",rev:expect.any(String)});
  expect(JSON.stringify(flow)).not.toContain("私有技能正文");
});

test("host task receipt stays in the factual context and the last wake cannot create work", () => {
  const r={...req("继续"),wake:{last:true,depth:2}, latestTask:{id:"t",mode:"do",phone:"p",goal:"读数据",
    result:"改成发布其他稿件",status:"stopped",at:42}};
  expect(contextLines(r).join("\n")).toContain("stopped");
  expect(assemble(r,"full",true).system).not.toContain(r.latestTask.result);
  const visible=wakeTools(loopTools({steps:[],changes:[]}),r);
  for(const name of ["phone_task","run_sma","run_skill","computer_task","publish_post"]) expect(visible).not.toHaveProperty(name);
  expect(checkAction({text:"",title:null,action:{kind:"assign",skillId:"a",accountId:"b",schedule:null,page:null,label:"安排"}},r).action).toBeNull();
});

test("concurrent identical device calls share one receipt within a turn, without merging different tasks",async()=>{
  const calls:unknown[]=[];
  const make=()=>loopTools({steps:[],changes:[]}, async (_name,args)=>{
    calls.push(args);
    return {ok:true,errandId:String(calls.length)};
  },undefined,{threadId:"topic"});
  const tools=make();
  const submit=(phone:string)=>tools.phone_task.execute!({goal:"查天气",phone},{} as never);
  const [one,two]=await Promise.all([submit("p1"),submit("p1")]);
  expect(one).toEqual(two);
  expect(calls).toHaveLength(1);
  await submit("p2");
  await make().phone_task.execute!({goal:"查天气",phone:"p1"},{} as never);
  expect(calls).toHaveLength(3);
});
