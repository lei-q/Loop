import { expect,test } from "bun:test";
import { current, emptyLabel,parseInput, replay,split,stats, type Store } from "./domain";
import { dataset, demo, fresh, recordExport,update } from "./store";
const row={question:"看看小红书粉丝数",source:"batch",consent:"auth-20261224",previous:"",observed:"旧回答",platform:"xhs",version:"v1"};
const label={...emptyLabel,reviewer:"staff",reason:"比较当前值",expected:"profile",status:"accepted",train:true,answer:"还没有今天的记录。"};
function add(s:Store,rows=[row]) {update(s,{type:"import",rows,authorized:true},"test")}
function mark(s:Store,id=1,v=label){update(s,{type:"label",id,revision:1,label:v},"test")}
test("手动导入、脱敏、去重，按来源及授权隔离",()=>{
  const s=fresh("test");
  expect(()=>update(s,{type:"import",rows:[row]},"test")).toThrow();
  const masked=parseInput('{"question":"小红书粉丝数 @匿名 13812345678 foo@example.com","consent":"auth-20261224"}',{source:"a"});
  expect(masked[0].question).toEqual("小红书粉丝数 [账号] [号码] [邮箱]");
  expect(masked[0].consent).toEqual(row.consent);
  expect(()=>parseInput('{"question":"a","consent":true}')).toThrow();
  expect(()=>parseInput('{"question":"a","consent":"13812345678"}')).toThrow();
  expect(()=>parseInput("a\n{bad}")).toThrow();
  add(s,[row,row,{...row,consent:""}]);
  expect(s.samples.map(x=>x.count)).toEqual([1,2]);
  expect(()=>mark(s,2)).toThrow();
  expect(dataset(s,split(row))).toHaveLength(0);
});
test("训练数据与内部回归分离，禁止无理想回答、无授权、过期提交和冲突标注",()=>{
  const s=fresh("test");
  add(s,[row,{...row,source:"b"}]);
  expect(()=>mark(s,1,{...label,answer:""})).toThrow();
  mark(s);expect(()=>mark(s)).toThrow();
  const result=dataset(s,split(row));
  expect(result).toHaveLength(1);
  for (const secret of ["旧回答","staff","auth-","比较当前值"]) expect(JSON.stringify(result)).not.toContain(secret);
  expect(result[0]).toMatchObject({messages:[{role:"user"},{role:"assistant",content:label.answer}]});
  expect(dataset(s,"regression")[0]).not.toHaveProperty("messages");
  mark(s,2,{...label,answer:"另一种回答"});
  expect(()=>dataset(s,split(row))).toThrow("冲突");
});
test("同问题固定分组，撤回后追溯旧导出并阻止旧凭据重新导入",()=>{
  const s=fresh("test");add(s);mark(s);
  expect(split({...row,question:row.question+"？"})).toBe(split(row));
  recordExport(s,split(row),3);
  update(s,{type:"revoke",consent:row.consent},"test");
  expect(dataset(s,split(row))).toHaveLength(0);
  expect(s.exports![0].withdrawn).toEqual([1]);
  expect(()=>add(s)).toThrow("撤回");
});
test("两轮保持独立快照，重新标注不篡改旧依据，移除原文同步清理证据",()=>{
  const s=demo("test");
  expect(s.rounds.map(r=>stats(r.results).fixed)).toEqual([1,1]);
  expect(s.rounds[0].guide.trend.phrases.length).toBe(1);
  expect(s.rounds[1].guide.trend.phrases.length).toBe(2);
  const old=JSON.stringify(s.rounds);
  update(s,{type:"label",id:6,revision:2,label:{...label,train:false,reason:"重新标注"}},"test");
  expect(JSON.stringify(s.rounds)).toBe(old);
  update(s,{type:"remove",id:6,revision:3},"test");
  expect(s.rounds[1].evidence).toEqual([]);
  expect(s.samples.some(x=>x.id===6)).toBe(false);
});
test("错误修正不能伤及已通过样本，不能切换成写回或覆盖竞品边界",()=>{
  const s=demo("test");
  const change={type:"round",parent:2,key:"trend",author:"reviewer",reason:"测试",hint:"更新提示",phrases:["粉丝"],references:[11]};
  expect(()=>update(s,change,"test")).toThrow("退步");
  expect(()=>update(s,{...change,references:[7]},"test")).toThrow("审核");
  expect(()=>update(s,{...change,key:"refresh"},"test")).toThrow("仅支持");
  const guide=structuredClone(current(s));
  guide.profile.phrases=["数据"];
  for(const [question,route] of [["看看小红书竞品数据","public"],["刷新小红书运营空间数据","refresh"],["查看抖音数据","skip"]] as const)
    expect(replay({...row,question},guide).route).toBe(route);
  expect(s.rounds.length).toBe(2);
});

test("问题处理要求复测、拒绝旧证据，删除时清理处理记录",()=>{
 const s=fresh("test")
 add(s)
 const x=s.samples[0]
 const base={type:"intervention",id:x.id,revision:x.revision,count:x.count}
 const record=(state:string,note="")=>update(s,{...base,state,note},"test")
 expect(()=>record("resolved","通过")).toThrow("复测")
 expect(()=>record("dismissed")).toThrow("依据")
 record("working")
 record("retest","改好后重新验证")
 record("resolved","通过，token=secret")
 expect(s.interventions?.at(-1)?.note).not.toContain("secret")
 expect(x.status).toBe("pending")
 x.count++
 expect(()=>record("working")).toThrow("变化")
 update(s,{type:"remove",id:x.id,revision:x.revision},"test")
 expect(s.interventions).toHaveLength(0)
})
