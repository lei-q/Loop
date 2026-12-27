import {checkChange,localHead} from "./asset-review";
import {digest,publicAssets} from "./assets";
import { z } from "zod";
import {proposals,candidates} from "./diagnose";
import {assessments,policy,classes,reusable,sameScope,scoped,status,today,type Life} from "./life";
import { current, emptyLabel, group, issues, keys, mask, score, split, stats, titles, trainable, xhsGuide,
  type Input, type Route, type Sample, type Store, type XhsRoute } from "./domain";

const field=(max:number)=>z.string().max(max).transform(mask);
const required=(max:number)=>field(max).refine(s=>!!s,"必填项不能为空");
const input=z.object({
  question:required(3000),previous:field(3000),observed:field(6000),source:required(100),
  platform:field(30).refine(s=>!s || /^[a-z][a-z0-9_-]*$/i.test(s)),version:field(80),
  consent:z.string().regex(/^(?:[a-z][a-z0-9_-]{1,79})?$/i),
}).strict();
const label=z.object({
  status:z.enum(["accepted","excluded","pending"]), expected:z.enum(Object.keys(titles) as [Route,...Route[]]),
  issue:z.enum(issues),reason:field(2000),answer:field(6000),reviewer:required(50),train:z.boolean(),
}).strict();
const id=z.number().int().positive();
const day=z.string().refine(v=>!v||(/^\d{4}-\d\d-\d\d$/.test(v)&&!isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v),"日期无效");
const life=z.object({
  kind:z.enum(Object.keys(classes) as [Life["kind"],...Life["kind"][]]),topic:field(80),
  platform:field(30).refine(s=>!s||/^[a-z][a-z0-9_-]*$/.test(s)),segment:field(40),stage:field(40),
  from:day,until:day,state:z.enum(["active","exception","mistake","paused","retired"]),
  evaluate:z.boolean(),training:z.boolean(),replaces:z.array(id).max(500),
}).strict();
const actions=z.discriminatedUnion("type",[
  z.object({type:z.literal("intervention"),id,revision:id,count:id,state:z.enum(["working","retest","resolved","dismissed"]),note:field(1000)}).strict(),
  z.object({type:z.literal("asset"),id:z.string().min(1).max(220),parent:z.string().regex(/^[0-9a-f]{16}$/),author:required(50),reason:required(600),checks:required(800),body:z.string().max(60000),rollback:id.optional()}),
  z.object({type:z.literal("release"),no:id,author:required(50),release:z.string().regex(/^v?\d+\.\d+\.\d+$/)}),
  z.object({type:z.literal("candidate"),signature:z.string().min(1).max(10000),decision:z.enum(["approve","dismiss","restore"]),parent:z.number().int().nonnegative(),author:required(50)}),
  z.object({type:z.literal("version"),no:id,decision:z.enum(["pause","resume"]),author:required(50)}),
  z.object({type:z.literal("successor"),id,revision:id,from:day,until:day,why:required(500),author:required(50),
    expected:z.enum(Object.keys(titles) as [Route,...Route[]]),answer:field(6000)}),
  z.object({type:z.literal("life"),id,revision:id,life,author:required(50),why:required(500),
    replace:z.array(id).max(500).default([])}),
  z.object({type:z.literal("adopt"),parent:z.number().int().nonnegative(),key:z.enum(keys as [XhsRoute,...XhsRoute[]]),author:required(50)}),
  z.object({type:z.literal("import"),rows:z.array(input).min(1).max(500),authorized:z.literal(true)}),
  z.object({type:z.literal("label"),id,revision:id,label}),
  z.object({type:z.literal("remove"),id,revision:id}),
  z.object({type:z.literal("revoke"),consent:z.string().regex(/^[a-z][a-z0-9_-]{1,79}$/i)}),
  z.object({type:z.literal("round"),parent:z.number().int().min(0),key:z.enum(keys as [XhsRoute,...XhsRoute[]]),
    hint:required(1500),phrases:z.array(required(60)).max(30),reason:required(600),author:required(50),
    references:z.array(id).min(1).max(500)}),
]);
export function fresh(engine:string):Store {
  return {samples:[],rounds:[],next:1,base:structuredClone(xhsGuide),engine};
}
export function fingerprint(x:Input & Pick<Sample,"flow">) {
  return JSON.stringify([group(x.question),x.previous,x.platform,x.observed,x.source,x.version,x.consent,x.flow]);
}
export function update(s:Store, action:unknown, engine:string) {
  const parsed=actions.safeParse(action);
  if(!parsed.success) throw Error("请核对输入字段、授权、必填项和长度。"+parsed.error.issues[0].path.join("."));
  const a=parsed.data;
  const now=new Date().toISOString();
  function invalidate(id:number){
    for(const e of s.exports??[])if(e.ids.includes(id)&&!e.withdrawn.includes(id))e.withdrawn.push(id);
  }
  if(a.type==="intervention"){
    const item=s.samples.find(x=>x.id===a.id&&x.status!=="excluded")
    if(!item||item.revision!==a.revision||item.count!==a.count)throw Error("样本已变化，请刷新并核对证据")
    const previous=s.interventions?.findLast(x=>x.id===item.id&&x.revision===a.revision&&x.count===a.count)
    if(a.state==="resolved"&&previous?.state!=="retest")throw Error("需要先登记处理措施并复测")
    if(a.state!=="working"&&!a.note)throw Error("请填写处理依据或复测结果")
    ;(s.interventions??=[]).push({id:a.id,revision:a.revision,count:a.count,state:a.state,note:a.note,at:now})
    return
  }
  if(a.type==="release"){
    if(!s.assets?.some(v=>v.no===a.no))throw Error("找不到本地版本");
    if(s.releases?.some(r=>r.no===a.no&&r.release===a.release))throw Error("已经记录该发布");
    (s.releases??=[]).push({no:a.no,author:a.author,release:a.release,at:now});
    return;
  }
  if(a.type==="asset"){
    const base=publicAssets().find(x=>x.id===a.id);
    if(!base)throw Error("找不到内置组件");
    const head=localHead(s,base);
    if(head.rev!==a.parent)throw Error("基线已变动，先重新核对");
    const rollback=s.assets?.find(x=>x.id===a.id&&x.no===a.rollback&&x.base===base.rev);
    if(a.rollback&&!rollback)throw Error("请选择同一基线的历史版本");
    const body=rollback?.before??a.body;
    const issues=checkChange(head.body,body);
    if(issues.length)throw Error(issues.join("、"));
    const list=s.assets??=[];
    list.push({...base,base:base.rev,no:list.length+1,rev:digest(body),previous:head.rev,before:head.body,body,
      author:a.author,reason:a.reason,checks:a.checks,at:now,rollback:a.rollback});
    return;
  }
  if(a.type==="version"){
    const view=assessments(s);
    if(!s.rounds.some(r=>r.no===a.no) || (a.decision==="pause"?!view.effective.includes(a.no):!view.paused.has(a.no)))throw Error("版本状态已变化");
    const log=[...(s.versionLog??[]),{no:a.no,action:a.decision,by:a.author,at:now}];
    const next=assessments({...s,versionLog:log});
    if(a.decision==="resume"&&(!next.effective.includes(a.no)||next.blocked.length||stats(score(s,next.guide)).broken))
      throw Error("恢复会导致退步或依赖的依据已失效");
    s.versionLog=log;
    return;
  }
  if(a.type==="candidate"){
    const p=candidates(s).find(c=>c.signature===a.signature);
    if(!p||a.parent!==s.rounds.length)throw Error("建议依据已更新，请刷新");
    if(a.decision!=="approve"){
      (s.decisions??=[]).push({key:p.signature,action:a.decision,by:a.author,at:now});
      return;
    }
    if(p.blocked||p.dismissed)throw Error("该候选已搁置或回放未通过");
    const draft=structuredClone(s);
    for(const x of p.inferred)update(draft,{type:"label",id:x.id,revision:x.revision,label:{...emptyLabel,
      status:"accepted",expected:p.key,reviewer:a.author,issue:"入口选错",reason:"按用户纠正批量复核，仅用于本地回归"}},engine);
    const validated=proposals(draft).find(v=>v.key===p.key);
    if(!validated||validated.blocked||JSON.stringify(validated.entry)!==JSON.stringify(p.entry))throw Error("重新验证未通过");
    update(draft,{type:"adopt",parent:a.parent,key:p.key,author:a.author},engine);
    Object.assign(s,draft);
    return;
  }
  if(a.type==="adopt"){
    const suggestion=proposals(s).find(p=>p.key===a.key);
    if(!suggestion||suggestion.blocked)throw Error("候选未通过验证，请重新检查");
    update(s,{type:"round",key:a.key,parent:a.parent,author:a.author,reason:suggestion.reason,
      ...suggestion.entry,references:suggestion.improved.map(x=>x.id)},engine);
    return;
  }
  if(a.type==="import"){
    if(a.rows.some(row=>row.consent && s.revoked?.includes(row.consent))) throw Error("批次包含已撤回的授权编号");
    const index=new Map(s.samples.filter(reusable).map(x=>[fingerprint(x),x]));
    for(const row of a.rows){
      const old=index.get(fingerprint(row));
      if(old){old.count++; continue;}
      const sample:Sample={...row,...emptyLabel,id:s.next++,count:1,created:now,reviewed:"",revision:1};
      index.set(fingerprint(row),sample);
      s.samples.unshift(sample);
    }
    return;
  }
  if(a.type==="revoke"){
    if(!s.samples.some(x=>x.consent===a.consent))throw Error("未找到该凭据");
    (s.revoked??=[]).push(a.consent);
    for(const x of s.samples.filter(x=>x.consent===a.consent)){
      invalidate(x.id);
      x.train=false; x.consent=""; x.revision++;
    }
    return;
  }
  if(a.type==="round"){
    if(a.parent!==s.rounds.length) throw Error("版本已更新，请刷新重试");
    const view=assessments(s);
    if(view.blocked.length)throw Error("请先在策略管理中处理入口冲突标注");
    if(!a.references.every(id=>view.regression.some(x=>x.id===id)))
      throw Error("只能关联审核通过且当前有效的通用小红书判断样本");
    const guide=structuredClone(current(s));
    if(["public","refresh"].includes(a.key) && a.phrases.length) throw Error("该场景仅支持修改提示");
    if(a.phrases.some(p=>p.length<2 || p.includes("[") || keys.some(k=>k!==a.key && guide[k].phrases.includes(p))))
      throw Error("短语至少两字，不能含脱敏占位符或与其他场景重复");
    const entry={hint:a.hint,phrases:[...new Set(a.phrases)]};
    if(JSON.stringify(entry)===JSON.stringify(guide[a.key])) throw Error("经验内容没有变化");
    const before=guide[a.key];
    guide[a.key]=entry;
    const results=score(s,guide);
    if(stats(results).broken) throw Error("有已通过样本发生退步，请调整后再保存");
    const evidence=s.samples.filter(x=>a.references.includes(x.id)).map(({id,revision,labelRevision,issue,reason,expected,reviewer})=>
      ({id,revision:labelRevision??revision,issue,reason,expected,reviewer}));
    s.rounds.push({no:a.parent+1,key:a.key,author:a.author,time:now,guide,before,reason:a.reason,evidence,
      references:[...new Set(a.references)],results,engine});
    return;
  }
  const sample=s.samples.find(x=>x.id===a.id);
  if(!sample || sample.revision!==a.revision) throw Error("样本已变化，请刷新");
  if(a.type==="successor"){
    if(sample.status!=="accepted"||status(policy(sample))!=="active")throw Error("只能从有效经验创建后续版本");
    if(!a.from||a.from<today()||a.until&&a.until<=a.from)throw Error("请检查生效日与失效日");
    if(a.expected==="manual"&&!a.answer)throw Error("请填写新策略");
    if(sample.expected===a.expected&&a.answer===sample.answer)throw Error("新策略没有变化");
    if(s.samples.some(y=>policy(y).replaces.includes(sample.id)&&status(policy(y))==="future"))
      throw Error("这条经验已有待生效的后续策略，请先核对生效时间");
    const draft=structuredClone(s);
    const target:Sample={...sample,id:draft.next++,count:1,revision:1,created:now,reviewed:now,source:"策略修订",observed:"",
      flow:undefined,correction:undefined,incoming:false,train:false,consent:"",changes:[],labelRevision:1,reviewer:a.author,
      expected:a.expected,answer:a.answer,reason:a.why,issue:"其他",life:{...policy(sample),training:false,replaces:[]}};
    draft.samples.unshift(target);
    update(draft,{type:"life",id:target.id,revision:1,author:a.author,why:a.why,replace:[sample.id],
      life:{...target.life,from:a.from,until:a.until}},engine);
    Object.assign(s,draft);
    return;
  }
  if(a.type==="life"){
    if(sample.status!=="accepted")throw Error("请先审核样本");
    const p={...a.life,replaces:[...new Set([...policy(sample).replaces,...a.replace])]};
    if(p.from&&p.until&&p.from>=p.until)throw Error("失效日必须晚于生效日");
    if(p.training&&scoped(p))throw Error("限定范围的经验仅用于内部核对");
    if(sample.platform&&p.platform!==sample.platform)throw Error("策略平台需与原问题的账号平台一致");
    const old=[...new Set(a.replace)].map(id=>s.samples.find(x=>x.id===id));
    if(old.length&&(p.state!=="active"||status(p)==="expired"||old.some(x=>!x||x===sample||x.status!=="accepted"||
        status(policy(x))!=="active"||!sameScope(p,policy(x)))))throw Error("只能替代同一范围内当前有效的其他经验");
    function change(x:Sample,next:Life,why:string,by:string){
      (x.changes??=[]).push({at:now,by,why,before:policy(x),after:next,revision:x.revision});
      x.labelRevision??=x.revision;
      x.life=next;x.revision++;
      if(x.train){invalidate(x.id);x.train=false}
    }
    for(const x of old as Sample[]){
      const prev=policy(x);
      const scheduled=p.from>today();
      if(scheduled&&prev.until&&prev.until<=p.from)continue;
      change(x,scheduled?{...prev,until:p.from}:{...prev,state:"retired"},"由 #"+sample.id+" 替代 · "+a.why,a.author);
    }
    change(sample,p,a.why,a.author);
    return;
  }
  if(a.type==="remove"){
    invalidate(a.id);
    s.samples=s.samples.filter(x=>x.id!==a.id);
    if(s.interventions)s.interventions=s.interventions.filter(x=>x.id!==a.id);
    for(const r of s.rounds)if(r.evidence)r.evidence=r.evidence.filter(v=>v.id!==a.id);
    return;
  }
  if(a.label.status==="accepted" && !a.label.reason) throw Error("请填写判断依据");
  if(a.label.status==="accepted" && a.label.expected==="manual" && !a.label.answer && a.label.issue!=="判断正确") throw Error("请用一句话告诉 LOOP 应该怎么回答");
  if(a.label.train && !trainable({...sample,...a.label})) throw Error("训练样本需有授权凭据编号、审核通过和理想回答");
  if(sample.train && (!a.label.train || sample.answer!==a.label.answer || sample.expected!==a.label.expected))invalidate(sample.id);
  if(sample.status==="accepted"){
    const prior=policy(sample);
    (sample.changes??=[]).push({at:now,by:a.label.reviewer,why:"重新审核",before:prior,after:policy({...sample,...a.label}),revision:sample.revision,
      prior:{answer:sample.answer,expected:sample.expected,reason:sample.reason}});
  }
  const changed=sample.expected!==a.label.expected||sample.issue!==a.label.issue||sample.answer!==a.label.answer||sample.reason!==a.label.reason;
  sample.labelRevision=changed?sample.revision+1:sample.labelRevision??sample.revision;
  Object.assign(sample,a.label,{reviewed:now,revision:sample.revision+1});
}
export function dataset(s:Store, name:"train"|"validation"|"regression"){
  const {usable,regression,blocked,blockedTraining,effective}=assessments(s);
  const unresolved=name==="regression"?blocked:blockedTraining.filter(x=>split(x)===name);
  if(unresolved.length)throw Error("存在冲突标注，请先到策略管理中处理 "+unresolved.map(x=>"#"+x.id).join("、"));
  const gold=usable.filter(trainable);
  if(name==="regression")return regression.map(x=>({
    id:x.id,revision:x.revision,question:x.question,previous:x.previous,platform:x.platform,expected:x.expected,
  }));
  const unique=new Map<string,Sample>();
  for(const x of gold){
    if(split(x)!==name) continue;
    const f=JSON.stringify([group(x.question),x.previous,x.platform]);
    const old=unique.get(f);
    if(old && (old.answer!==x.answer || old.expected!==x.expected)) throw Error("相同输入存在冲突标注，请复核 #"+old.id+" 和 #"+x.id);
    unique.set(f,x);
  }
  return [...unique.values()].map(x=>({
    schema:"loop.sft.v1",id:x.id,revision:x.revision,split:name,
    messages:[{role:"user",content:[x.platform && "指定账号平台 "+x.platform,x.previous && "上一问 "+x.previous,x.question].filter(Boolean).join("\n")},
      {role:"assistant",content:x.answer}],
    label:{expected:x.expected,issue:x.issue},observedVersion:x.version,skillRound:effective.at(-1)??0,effectiveRounds:effective,
    validity:{from:policy(x).from,until:policy(x).until,kind:policy(x).kind},
  }));
}
export function recordExport(s:Store,name:"train"|"validation",revision:number){
  const lines=dataset(s,name);
  if(!lines.length)throw Error("此集合暂无符合条件的样本");
  (s.exports??=[]).unshift({name,revision,time:new Date().toISOString(),ids:lines.map(x=>x.id),withdrawn:[]});
  return lines;
}
export function demo(engine:string){
  const s=fresh(engine);
  for(const key of keys)s.base[key].phrases=[];
  const samples:[string,Route?,string?,string?][]=[
    ["小红书最近发的笔记表现怎么样？","overview"],
    ["我小红书上周涨了多少粉？","trend"],
    ["这篇小红书笔记有多少收藏？","note"],
    ["看看小红书竞品最近的曝光数据","public"],
    ["小红书现在有多少粉丝？","profile"],
    ["小红书粉丝最近一直在减少吗？","trend","只展示了当前粉丝数。"],
    ["抖音帮我找三个同类账号"],
    ["那昨天呢？",undefined,"返回了当前主页粉丝数。","我的小红书粉丝多少？"],
    ["小红书这篇笔记为什么没人看？"],
    ["帮我做上周的小红书复盘"],
    ["看一下小红书粉丝的增减情况","trend","只给了主页粉丝总量。"],
  ];
  for(const [question,expected,observed="",previous=""] of samples){
    update(s,{type:"import",authorized:true,rows:[{question,previous,observed,platform:"",version:"示例 0.1",source:"合成样本",consent:""}]},engine);
    if(expected)update(s,{type:"label",id:s.samples[0].id,revision:1,label:{...emptyLabel,status:"accepted",expected,
      issue:observed?"入口选错":"判断正确",reason:observed?"要比较区间内的变化，单个时点不足以回答。":"先核对问题与数据来源。",reviewer:"示例审核员"}},engine);
  }
  s.samples[0].count=4;
  update(s,{type:"round",parent:0,key:"trend",author:"示例审核员",reason:"粉丝增减需要比较不同时点，不能只报当前总量。",
    hint:s.base.trend.hint,phrases:["粉丝的增减"],references:[11]},engine);
  update(s,{type:"round",parent:1,key:"trend",author:"示例审核员",reason:"补充连续减少的问法，区分连续下滑与单次净减少。",
    hint:s.base.trend.hint+"判断是否持续下滑时，至少核对多个相邻时段。",phrases:["粉丝的增减","一直在减少"],references:[6]},engine);
  return s;
}

// Seed only the isolated, synthetic workspace. The marker prevents restoring
// demo samples deliberately removed by a reviewer.
export function demoStrategies(s:Store,engine:string){
  if(s.demoStrategies)return;
  s.demoStrategies=true;
  const id=s.next++;
  const before=new Date();before.setMonth(before.getMonth()-3);
  const when=before.toISOString();
  const x:Sample={...emptyLabel,question:"这周小红书选题优先看什么？",observed:"",expected:"manual",id,count:1,revision:1,
    source:"策略演示",created:when,reviewed:when,status:"accepted",reviewer:"示例审核员",version:"模拟",consent:"",previous:"",platform:"xhs",
    answer:"A · 优先尝试不同选题，比较内容覆盖人数。",reason:"早期目标是扩大覆盖。",issue:"其他"};
  x.life={...policy(x),topic:"选题优先级",from:today(before),training:false,evaluate:false};
  s.samples.push(x);
  update(s,{type:"successor",id,revision:1,author:"示例审核员",from:today(),until:"",expected:"manual",
    answer:"B · 优先选择能带来有效咨询的主题。",why:"演示情境中运营目标调整为有效咨询。"},engine);
}
export function demoEvidence(s:Store){
  if(s.demoEvidence)return;
  s.demoEvidence=true;
  const examples=[
    ["小红书最近粉丝涨没涨？","主页显示目前有 1,230 名粉丝。","trend"],
    ["帮我看小红书粉丝的涨跌","目前有 1,230 名粉丝。","trend"],
    ["现在小红书粉丝数多少？","主页当前显示 1,230 名粉丝。","profile"],
  ] as const;
  for(const [question,observed,expected] of examples){
    const wrong=expected==="trend";
    s.samples.push({...emptyLabel,question,observed,expected,id:s.next++,count:1,revision:1,source:"链路示例",created:new Date().toISOString(),
      reviewed:new Date().toISOString(),status:"accepted",reviewer:"示例审核员",version:"模拟",consent:"",previous:"",platform:"xhs",
      reason:wrong?"增减需要前后两个时点。":"总量可直接查看主页。",issue:wrong?"入口选错":"判断正确",
      flow:{v:1,mode:"full",steps:[
        {kind:"policy",id:"xhs.data.profile"},{kind:"skill",id:"conversation.general.review",status:"loaded"},{kind:"tool",id:"get_account",status:"called"},
      ]}});
  }
}
