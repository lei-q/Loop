import {expect,test} from "bun:test";
import {activeWork,attentionRank,dailyBrief} from "../src/loop/brief";
import {coverage,dimension,readings,suggestion,type Fact} from "../src/loop/evolution";
import {separate,latestCheck} from "../src/loop/compatibility";
import type {Assigned,PhoneView,RunView,TodayView} from "../src/loop/api";

test("优先说明登录异常，完成数来自整天统计，最近记录只做摘要",()=>{
  const day={accounts:[{status:"hot",handle:"甲",delta:15},{status:"bad",handle:"乙",statusNote:"登录失效"}],
    done24h:61,failed24h:2,recent:[],asks:[{}],drafts:[{},{}]} as TodayView;
  const report=dailyBrief(day);
  expect(report.lead?.handle).toBe("乙");
  expect(report.headline).toContain("登录失效");
  expect(report.count).toBe(3);
  expect(report.result).toBe("完成 61 项，失败 2 项");
  expect(attentionRank(day.accounts[1])).toBeLessThan(attentionRank(day.accounts[0]));
  expect(dailyBrief({...day,accounts:[],asks:[],drafts:[]}).headline).toContain("暂无待办");
});

test("排队和等待决策不计入正在执行的任务",()=>{
  const state=activeWork({upcoming:[{status:"queued"},{status:"waiting"},{status:"running"}],
    oneOffs:[{status:"running"},{status:"asking"}]} as Assigned);
  expect(state.total).toBe(2);
  expect(state.waiting).toBe(2);
  expect(activeWork().total).toBe(0);
});

test("画像按维度去重，三条真实改写才给出建议",()=>{
  const example={kind:"example",text:"",draft:"谢谢！",finalText:"谢谢"} as Fact;
  const tagged={...example,kind:"rule",text:"【底线】回复不要带报价"};
  expect(dimension(tagged)).toBe(7);
  expect(coverage([])).toBe(0);
  expect(coverage([tagged,example,example])).toBe(25);
  expect(suggestion([example,example])).toBeUndefined();
  expect(suggestion([example,example,example])?.removed).toBe(3);
  expect(suggestion([example,example,{...example,finalText:"好！"}])).toBeUndefined();
});

test("同一次读数只出现一次，无法区分的同名作品不混算",()=>{
  const p={title:"早午餐",likes:1,saves:null,comments:2,read_at:2};
  const shots=[[p],[p],[p,p],[{...p,read_at:5}]].map((posts,i)=>({at:i+2,followers:6,posts}));
  expect(readings(shots,p.title).map(x=>x.at)).toEqual([2,5]);
  expect(readings([{...shots[0],posts:[p,p]}],p.title)).toEqual([]);
});

test("测试机必须独立，历史、别的账号、其他流程和未结束记录均不能作为通过依据",()=>{
  const phone={id:"A",serial:"one",cloud:"aaa"} as PhoneView;
  expect(separate(phone,{...phone,id:"B"})).toBe(false);
  expect(separate(phone,{...phone,id:"B",serial:"two"})).toBe(false);
  expect(separate(phone,{id:"B",serial:"two"} as PhoneView)).toBe(true);
  const run={phoneId:"B",accountId:"test",skillId:"read",startedAt:100,endedAt:105,status:"done"} as RunView;
  const latest=(rows:RunView[])=>latestCheck(rows,"B","test","read",100);
  expect(latest([{...run,phoneId:"A"},{...run,accountId:"other"},{...run,skillId:"post"},
    {...run,startedAt:99},{...run,endedAt:null}])).toBeUndefined();
  expect(latest([{...run,endedAt:110,status:"failed"},run])?.status).toBe("failed");
});
