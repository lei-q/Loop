import {test,expect} from "bun:test";
import {demo,demoStrategies,fresh,dataset,recordExport,update} from "./store";
import {emptyLabel,current,split,trainable,type Store,type Sample} from "./domain";
import {assessments,policy,today,type Life} from "./life";
import {inventory} from "./inventory";
import {catalog} from "./catalog";
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

function after(days:number){
  const d=new Date();d.setDate(d.getDate()+days);return today(d);
}
const row={question:"小红书粉丝数",previous:"",platform:"xhs",version:"",source:"测试",observed:"旧回答",consent:"refA"};
function add(s:Store,answer="看总量",expected="profile"){
  update(s,{type:"import",authorized:true,rows:[row]},"test");
  const x=s.samples[0];
  update(s,{type:"label",id:x.id,revision:x.revision,label:{...emptyLabel,answer,expected,reason:"人工确认",reviewer:"test",status:"accepted",train:true}},"test");
  return x;
}
function change(s:Store,x:Sample,d:Partial<Life>,replace:number[]=[]){
  update(s,{type:"life",id:x.id,revision:x.revision,author:"test",why:"策略调整",life:{...policy(x),...d},replace},"test");
}
test("同一问题新旧答案不合并，冲突拦截，替代后旧证据退出评测和训练，已导出标记清退",()=>{
  const s=fresh("test"),a=add(s);
  recordExport(s,split(a),2);
  const b=add(s,"看趋势","trend");
  expect(s.samples.length).toBe(2);
  expect(assessments(s).conflicts.size).toBe(2);
  expect(()=>dataset(s,"regression")).toThrow("冲突");
  expect(()=>dataset(s,split(a))).toThrow("冲突");
  change(s,b,{},[a.id]);
  expect(assessments(s).state(a)).toBe("retired");
  expect(dataset(s,"regression").map(x=>x.id)).toEqual([b.id]);
  expect(dataset(s,split(a))).toHaveLength(0);
  expect(s.exports![0].withdrawn).toEqual([a.id]);
  expect(policy(b).replaces).toEqual([a.id]);
  expect(trainable(b)).toBeFalse();
});
test("按日期接替，边界不重叠，到期不复活，修订不复制授权和运行轨迹",()=>{
  const s=fresh("test"),a=add(s);
  a.flow={v:1,mode:"account",steps:[]};
  update(s,{type:"successor",id:a.id,revision:a.revision,author:"test",why:"规则变更",expected:"trend",answer:"B",from:after(1),until:after(5)},"test");
  const b=s.samples[0];
  expect(assessments(s).regression.map(x=>x.id)).toEqual([a.id]);
  expect(assessments(s,after(1)).regression.map(x=>x.id)).toEqual([b.id]);
  expect(assessments(s,after(5)).regression).toBeEmpty();
  expect(b.consent).toBe("");expect(b.flow).toBeUndefined();
  expect(s.samples[1].answer).toBe("看总量");
});
test("同一账号不同阶段隔离，通用规则和模型训练不能混入限定经验",()=>{
  const s=fresh("test"),a=add(s),b=add(s,"看趋势","trend");
  change(s,a,{stage:"冷启动",training:false});
  change(s,b,{stage:"成熟期",training:false});
  expect(assessments(s).conflicts.size).toBe(0);
  expect(assessments(s).usable.length).toBe(2);
  expect(dataset(s,"regression")).toBeEmpty();
  expect(()=>change(s,b,{},[a.id])).toThrow("同一范围");
  expect(()=>change(s,a,{training:true})).toThrow("限定范围");
  expect(()=>change(s,a,{until:"2027-02-30"})).toThrow();
  expect(()=>change(s,b,{from:after(2),until:today()})).toThrow("失效日");
});
test("依据失效时级联跳过旧版本，重新启用可恢复，历史快照不变",()=>{
  const s=demo("test"),x=s.samples.find(x=>x.id===11)!;
  const old=JSON.stringify(s.rounds);
  change(s,x,{until:after(1)});
  expect(assessments(s).effective).toEqual([1,2]);
  expect(assessments(s,after(1)).skipped).toEqual([1,2]);
  change(s,x,{state:"exception"});
  expect(current(s).trend.phrases).toEqual([]);
  change(s,x,{state:"active",until:""});
  expect(current(s).trend.phrases).toHaveLength(2);
  expect(JSON.stringify(s.rounds)).toBe(old);
});
test("私有策略之间的分歧不冻结通用评测，手动指定主题可发现不同问法的冲突",()=>{
  const s=demo("test"),a=add(s),b=add(s,"查看历史","trend");
  b.question="另一种问法";
  for(const x of [a,b])change(s,x,{topic:"查看粉丝数据",segment:"品牌组",training:false});
  expect(assessments(s).conflicts.size).toBe(2);
  expect(assessments(s).blocked).toBeEmpty();
  expect(dataset(s,"regression")).toHaveLength(7);
  change(s,a,{state:"mistake"});
  expect(assessments(s).conflicts.size).toBe(0);
});
test("示例只生成一次，原策略与后续策略均可查，不变更通用入口",()=>{
  const s=demo("test");
  demoStrategies(s,"test");demoStrategies(s,"test");
  expect(s.samples).toHaveLength(13);
  expect(assessments(s).state(s.samples[0])).toBe("active");
  expect(assessments(s).state(s.samples.at(-1)!)).toBe("retired");
  expect(assessments(s).effective).toEqual([1,2]);
});
test("能力目录区分禁用、已提供未读取和已读取，不返回配置或技能正文",()=>{
  const root=mkdtempSync(join(tmpdir(),"loop-atlas-"));
  try{
    const file=(path:string,body:string)=>{const dir=join(root,...path.split("/").slice(0,-1));mkdirSync(dir,{recursive:true});writeFileSync(join(root,path),body)};
    const skill="---\nname: 样例\n---\nSECRET_TEXT";
    file("skills/conversation/builtin.md",skill);file("local/skills/sample/SKILL.md",skill);
    file("local/plugins/plugin1/plugin.json",JSON.stringify({name:"plugin1"}));
    file("local/plugins/plugin1/skills/util.md",skill);
    file("local/settings.json",JSON.stringify({skills:{disabled:["user:sample"]},secret:"SECRET_KEY"}));
    const settings=join(root,"local/settings.json"),data=inventory(true,root,settings);
    expect(JSON.stringify(data)).not.toMatch(/SECRET/);
    expect(data.rows.find(r=>r.id==="user:sample")?.status).toBe("已关闭");
    expect(data.rows.find(r=>r.id==="plugin:plugin1:util")?.status).toBe("插件已关闭");
    expect(inventory(false,root,settings).rows.some(r=>r.id.startsWith("user:"))).toBeFalse();
    const s=fresh("test"),x=add(s);
    x.flow={v:1,mode:"full",catalog:["builtin"],steps:[{kind:"skill",id:"extra"},{kind:"skill",id:"extra"}]};
    const list=catalog(s,data.rows);
    expect(list.find(r=>r.id==="builtin")).toMatchObject({offered:1,cases:[]});
    expect(list.find(r=>r.id==="extra")?.cases).toHaveLength(1);
  }finally{if(root.startsWith(join(tmpdir(),"loop-atlas-")))rmSync(root,{recursive:true,force:true})}
});
