import type {Capability} from "./inventory";
import type {Store,Sample} from "./domain";
import {name} from "./diagnose";

export type Entry=Capability&{cases:Sample[];offered:number;failed:number;revs:Set<string>};
export function catalog(s:Store,rows:Capability[]){
  const index=new Map<string,Entry>();
  function item(kind:Capability["kind"],id:string,row?:Capability){
    const k=kind+"|"+id;
    if(!index.has(k))index.set(k,{...(row??{kind,id,name:name(id),status:"当前未核实",origin:"仅见于记录"}),cases:[],offered:0,failed:0,revs:new Set()});
    return index.get(k)!;
  }
  for(const row of rows)item(row.kind,row.id,row);
  for(const x of s.samples){
    if(!x.flow||x.status==="excluded")continue;
    const offered=new Set<Entry>(),seen=new Set<Entry>(),failed=new Set<Entry>();
    for(const id of x.flow.catalog??[])offered.add(item("技能",id));
    for(const id of x.flow.initialTools??[])offered.add(item("工具",id));
    for(const t of x.flow.steps){
      const kind=({policy:"规则",skill:"技能",file:"技能",selected:"技能",tool:"工具",flow:"手机流程",script:"脚本",delegate:"助手"} as const)[t.kind];
      const b=item(kind,t.id);
      if(t.kind==="selected")offered.add(b);
      if(t.rev)b.revs.add(t.rev);
      seen.add(b);
      if(t.status==="failed")failed.add(b);
    }
    for(const b of offered)b.offered++;
    for(const b of seen)b.cases.push(x);
    for(const b of failed)b.failed++;
  }
  return [...index.values()];
}
