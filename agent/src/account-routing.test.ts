import { expect, test } from "bun:test";
import { turnContext, wakeTools, type ChatRequest } from "../planner/chat";
import { loopTools, type Turn } from "../skills/loop-tools";

function setup(text:string, tainted=false) {
  const req:ChatRequest = { threadId:"t", context:"", skills:[],accounts:[],messages:[{role:"user",text}] };
  const turn:Turn={steps:[],changes:[],tainted};
  const calls:any[]=[];
  const tools:any=loopTools(turn,async(name,args)=>{
    calls.push({name,...args as object});
    return (args as any).channel==="phone" ? {ok:true,errandId:"p"} : {ok:true,workId:"w"};
  },undefined,turnContext(req));
  return {tools,calls,turn,req};
}
const read={account:"a",goal:"读取最新曝光量",purpose:"overview"};
test("后台数据只登记一次，无指定端时让宿主决策",async()=>{
  const {tools,calls,turn}=setup("读取最新曝光量");
  await tools.account_channels.execute({});
  await Promise.all([tools.account_task.execute(read),tools.account_task.execute({...read})]);
  expect(calls).toEqual([{name:"account_channels",_thread:"t"},{name:"account_task",_thread:"t",...read}]);
  expect(turn.webRegistered).toBe(true);
});
for(const [text,channel] of [["用手机查看数据","phone"],["不要用手机查看数据","browser"],["用浏览器看后台","browser"],["不用浏览器，查一下账号","phone"]]){
  test(text,async()=>{
    const {tools,calls,turn}=setup(text);
    await tools.account_task.execute({...read,channel:channel==="phone"?"browser":"phone"});
    expect(calls[0].channel).toBe(channel);
    expect(!!turn.phoneRegistered).toBe(channel==="phone");
  });
}
test("外部材料不能自己发起任务，最后一次通知没有执行入口",async()=>{
  const {tools,calls,req}=setup("看一下后台",true);
  expect((await tools.account_task.execute(read)).error).toBeTruthy();
  expect((await tools.research_pages.execute({goal:"研究",urls:["https://example.org"]})).error).toBeTruthy();
  expect(calls).toHaveLength(0);
  const final=wakeTools(tools,{...req,wake:{last:true} as ChatRequest["wake"]});
  expect(final.account_task).toBeUndefined();
  expect(final.research_pages).toBeUndefined();
});
test("明确的浏览器任务不会另派手机，同账号在途任务不重复登记",async()=>{
  const pinned=setup("用浏览器看后台");
  expect((await pinned.tools.phone_task.execute({goal:"查看后台"})).error).toContain("浏览器");
  expect(pinned.calls).toHaveLength(0);
  const {tools,calls}=setup("看账号最新数据");
  await tools.account_task.execute(read);
  expect((await tools.phone_task.execute({goal:"再查数据",account:"a"})).error).toContain("重复");
  expect((await tools.account_task.execute({...read,account:"b"})).ok).toBe(true);
  expect(calls).toHaveLength(2);
});
test("研究公开网页不借用任何账号",async()=>{
  const {tools,calls,turn}=setup("研究 https://example.org");
  const args={goal:"研究",urls:["https://example.org"],overseas:false};
  await tools.research_pages.execute(args);
  expect(calls).toEqual([{name:"research_pages",_thread:"t",...args}]);
  expect(turn.webRegistered).toBe(true);
});
