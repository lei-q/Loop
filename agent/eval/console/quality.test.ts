import {test,expect} from "bun:test";
import {candidates} from "./diagnose";
import {demo,demoEvidence,update,fresh} from "./store";
import {assessments} from "./life";
import {emptyLabel,current} from "./domain";
import {publicAssets} from "./assets";
import {localHead} from "./asset-review";
import {totals,clusters,compareReleases} from "./quality";
import {summary} from "./reports";

test("独立计算任务完成、调用失败和纠正信号，版本和日期范围互相隔离",()=>{
  const data=[["phone.done",3],["pc.failed",1],["flow.stopped",1],["skill.failed",2],["tool.ok",4],
    ["correction",2],["request",10],["repeat",1]].map(([key,count])=>({day:50,key:String(key),count:Number(count),version:"0.2.1",ms:0,cents:0}));
  const q=totals([...data,{...data[0],day:43},{...data[0],version:"other"}],7,"0.2.1",50);
  expect(q).toMatchObject({done:3,failed:1,stopped:1,requests:13,corrections:3,repeat:1,calls:6,failures:2});
  expect(q.series.at(-1)).toMatchObject({day:50,done:3,failed:1,stopped:1});
});
test("未配置时不访问网络，非本机明文地址不发送凭据",async()=>{
  expect((await summary("","")).status).toBe("unconfigured");
  expect((await summary("http://example.org","private")).status).toBe("offline");
});
test("故障自动聚合，不为失败调用生成入口修改",()=>{
  const s=demo("qa");demoEvidence(s);
  for(const x of s.samples)x.flow={v:1,mode:"full",steps:[{kind:"tool",id:"computer_task",status:"failed"}]};
  expect(clusters(s)[0].count).toBeGreaterThan(3);
  expect(candidates(s)).toBeEmpty();
});
test("回滚停用依赖轮次，恢复保留依据和审计",()=>{
  const s=demo("qa");
  const saved=structuredClone(current(s));
  const change=(decision:string)=>update(s,{type:"version",no:1,decision,author:"qa"},"qa");
  change("pause");
  expect(assessments(s).skipped).toEqual([1,2]);
  expect(current(s)).toEqual(s.base);
  change("resume");
  expect(current(s)).toEqual(saved);
  expect(s.versionLog?.length).toBe(2);
});
test("自动提炼明确纠正，确认前不改标注，批量采纳不授权训练",()=>{
  const s=fresh("qa");
  for(const [i,question] of ["小红书粉丝增减情况","小红书粉丝最近一直在减少吗？"].entries()){
    s.samples.push({...emptyLabel,id:i+1,incoming:true,question,previous:"",observed:"目前粉丝共 1000",platform:"xhs",version:"",source:"测试",consent:"",
      count:1,created:"",reviewed:"",revision:1,correction:"我问的是小红书近7天粉丝净增多少"});
  }
  const p=candidates(s)[0];
  expect(p?.inferred.length).toBe(2);
  expect(s.samples.every(x=>x.status==="pending")).toBeTrue();
  const action=(decision:string)=>update(s,{type:"candidate",signature:p.signature,parent:0,author:"test",decision},"qa");
  action("dismiss");
  expect(()=>action("approve")).toThrow();
  action("restore");
  action("approve");
  expect(s.rounds[0].references).toHaveLength(2);
  expect(s.samples.every(x=>!x.train&&x.status==="accepted")).toBeTrue();
  expect(()=>action("approve")).toThrow();
});

test("不同样本量下按版本比较比率，无样本不判定为好转",()=>{
  const version=(v:string,n:number,f:number)=>[{key:"pc.done",count:n-f},{key:"pc.failed",count:f}].map(r=>({...r,day:21,version:v,ms:0,cents:0}));
  const a=version("0.2.9",20,4), b=version("0.2.10",100,6);
  expect(compareReleases([...a,...b],21)?.changes[0].delta).toBeCloseTo(-14);
  expect(compareReleases([...a,...version("0.2.11",9,1)],21)?.changes[0].delta).toBeNull();
});
test("版本候选只来自内置目录，验证依据必填，回滚保留完整历史",()=>{
  const items=publicAssets();
  expect(items.some(x=>x.id==="prompt/identity")).toBeTrue();
  expect(items.some(x=>x.id==="conversation/platforms/douyin/references/platform-rules.md")).toBeTrue();
  const base=items.find(x=>x.id==="conversation/execution/video-production/SKILL.md")!;
  const s=fresh("qa");
  const change={type:"asset",id:base.id,parent:base.rev,body:base.body+"\n修改",reason:"观察到重复问题",checks:"拒绝缺少产物",author:"qa"};
  expect(()=>update(s,{...change,id:"../private"},"qa")).toThrow();
  expect(()=>update(s,{...change,checks:""},"qa")).toThrow();
  expect(()=>update(s,{...change,body:"丢失元数据"},"qa")).toThrow();
  update(s,change,"qa");
  expect(()=>update(s,change,"qa")).toThrow();
  expect(localHead(s,base).body).toEqual(change.body);
  update(s,{...change,parent:localHead(s,base).rev,rollback:1},"qa");
  expect(localHead(s,base).body).toEqual(base.body);
  expect(s.assets).toHaveLength(2);
  update(s,{type:"release",no:2,release:"v1.2.3",author:"tester"},"qa");
  expect(s.releases?.[0].no).toBe(2);
});
