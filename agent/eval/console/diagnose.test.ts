import {test,expect} from "bun:test";
import {Database} from "bun:sqlite";
import {evidence} from "./evidence";
import {demo,demoEvidence,update} from "./store";
import {components,diagnose,proposals} from "./diagnose";
import {createFauxCore,fauxAssistantMessage,fauxToolCall} from "@earendil-works/pi-ai";
import {chatPi} from "../../planner/chat";

test("逐条记录手选与动态技能、失败、未知 ID 和版本，不把正文、路径和参数写入轨迹",async()=>{
  const core=createFauxCore({});
  const route={model:core.getModel(),api:{stream:core.stream,streamSimple:core.streamSimple},apiKey:"test",
    route:{model:"test",price:{input:0,output:0}}};
  core.setResponses([
    ...["first","failed","privateId"].map(id=>fauxAssistantMessage([fauxToolCall("use_skill",{id})],{stopReason:"toolUse"})),
    fauxAssistantMessage("结束")
  ]);
  const r=await chatPi({} as never,{
    messages:[{role:"user",text:"用两个技能做个实验"}],context:"",skills:[],accounts:[],
    aiSkills:[{id:"manual",name:"手选",instructions:"不应保留的正文",tools:[]}],
    skillCatalog:["first","failed","not-used"].map(id=>({id,name:id,description:id})),
  },"chat",async(_,args:any)=>{
    if(args.id!=="first")throw Error("不应保留的错误原因");
    return {name:"first",instructions:"不应保留的说明",dir:"privatePath",tools:[]};
  },undefined,route as never);
  if(!("trace" in r))throw Error("missing trace");
  const trace=r.trace.patches.flow;
  expect(trace.steps.filter(t=>["selected","skill"].includes(t.kind)).map(t=>[t.id,t.status])).toEqual([
    ["manual",undefined],["first","loaded"],["failed","failed"],["unknown","failed"],
  ]);
  expect(trace.steps.find(t=>t.id==="first")?.rev).toHaveLength(10);
  expect(JSON.stringify(trace)).not.toMatch(/不应保留|privateId|privatePath/);
  expect(trace.catalog).toContain("not-used");
  expect(trace.steps.some(t=>t.id==="not-used")).toBeFalse();
});
test("按回答 ID 读轨迹，旧数据只保留有限标识，参数及技能内容不进入调试台",()=>{
  const db=new Database(":memory:");
  db.exec("CREATE TABLE message(id TEXT,thread_id TEXT,role TEXT,refs TEXT);CREATE TABLE chat_trace(id INTEGER PRIMARY KEY,message_id TEXT,thread_id TEXT,tools TEXT,patches TEXT)");
  const saved:import("../../planner/skill-trace").SkillTrace={v:1,mode:"full",steps:[{kind:"tool",id:"get_account",status:"called"}]};
  for(const id of ["new","old","missing"]){
    db.query("INSERT INTO message VALUES(?, 'a','loop',?)").run(id,JSON.stringify({tools:id==="old"?[{name:"use_skill",args:{id:"conversation.general.review",path:"secret"},result:"secret"}]:[]}));
    if(id!=="missing")db.query("INSERT INTO chat_trace(message_id,thread_id,tools,patches) VALUES(?,'a',?,?)")
      .run(id,'[{"name":"use_skill","isError":false}]',id==="new"?JSON.stringify({flow:saved}):"{}");
  }
  const a=evidence(db,[1,2,3]);
  expect(a.get(1)).toEqual(saved);
  expect(a.get(2)).toMatchObject({partial:true,steps:[{kind:"skill",id:"conversation.general.review",status:"called"}]});
  expect(JSON.stringify([...a])).not.toContain("secret");
  expect(a.has(3)).toBeFalse();db.close();
});
test("聚合纠正并对照正确样本，保存前重算，保存后不反复建议",()=>{
  const s=demo("test");demoEvidence(s);
  const b=components(s).find(b=>b.step.kind==="skill")!;
  expect([b.wrong,b.correct]).toEqual([2,1]);
  expect(diagnose(b.cases[0])).toContain("入口选择");
  expect(proposals(s)[0]).toMatchObject({blocked:false,checked:8,failed:[],counts:{fixed:2,broken:0}});
  const accept={type:"adopt",parent:2,key:"trend",author:"test"};
  update(s,accept,"test");
  expect(s.rounds.at(-1)?.references).toHaveLength(2);
  expect(proposals(s)).toHaveLength(0);
  expect(()=>update(s,accept,"test")).toThrow();
});
test("当时已给出正确入口或固定边界检查失败时，不能靠改入口消除错误",()=>{
  const s=demo("test");demoEvidence(s);
  const step=s.samples.at(-2)!.flow!.steps[0];
  step.id="xhs.data.trend";
  expect(proposals(s)).toBeEmpty();
  step.id="xhs.data.profile";
  s.base.profile.phrases.push("净增多少");
  expect(proposals(s)[0]).toMatchObject({blocked:true,failed:[["小红书近7天粉丝净增多少","trend"]]});
});
test("已有正确回答受影响或工具报错时不能直接归因并采纳",()=>{
  const s=demo("test");demoEvidence(s);
  const x=s.samples.at(-1)!;
  x.expected="manual";x.question="小红书粉丝涨跌以外，我只关心当前粉丝总数";
  expect(proposals(s)[0].blocked).toBe(true);
  expect(()=>update(s,{type:"adopt",parent:2,key:"trend",author:"test"},"test")).toThrow();
  s.samples.at(-2)!.flow!.steps.push({kind:"tool",id:"get_account",status:"failed"});
  expect(proposals(s)).toBeEmpty();
});
