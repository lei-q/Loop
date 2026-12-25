import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { SkillTrace, Step } from "../../planner/skill-trace";

const id=z.string().regex(/^[\p{L}\d_.:/-]{1,120}$/u).refine(s=>!/\d{8}|:\/\//.test(s));
const step=z.object({
  kind:z.enum(["policy","selected","skill","file","flow","script","tool","delegate"]),
  id,rev:z.string().regex(/^[a-f0-9]{10}$/).optional(),agent:id.optional(), chars:z.number().int().nonnegative().optional(), phase:z.enum(["initial","expanded"]).optional(),
  status:z.enum(["called","loaded","pending","failed"]).optional()
});
const flow=z.object({v:z.literal(1),mode:id,steps:z.array(step).max(120),partial:z.boolean().optional(),
  catalog:z.array(id).max(250).optional(),initialTools:z.array(id).max(250).optional()});
type Row={seq:number;flow:string|null;mode:string|null;tools:string;last:string};
function parse(raw:string|null){try{return JSON.parse(raw??"null")}catch{return null}}
function read(row:Row):SkillTrace|undefined{
  const saved=flow.safeParse(parse(row.flow));
  if(saved.success)return saved.data;
  // An old turn only retained the tail of tool references. Never infer which
  // invocation belongs to which id if a tool ran several times.
  const tools=z.array(z.object({name:id,isError:z.boolean().optional()})).safeParse(parse(row.tools));
  const last=z.array(z.object({name:id,target:id.nullish(),failed:z.number().nullable()})).safeParse(parse(row.last));
  const tail=last.success?last.data:[];
  const calls=tools.success&&tools.data.length?tools.data:tail.map(t=>({name:t.name,isError:!!t.failed}));
  const steps:Step[]=calls.slice(0,120).map(c=>{
    const kind=c.name==="use_skill"?"skill":c.name==="skill_file"?"file":c.name==="run_skill"?"flow":c.name==="run_sma"?"script":"tool";
    const matches=tail.filter(x=>x.name===c.name);
    const target=matches.length===1&&calls.filter(t=>t.name===c.name).length===1?matches[0].target:null;
    return {kind,id:kind!=="tool"?(target??"unknown"):c.name,status:c.isError?"failed":"called"};
  });
  if(!steps.length&&!row.mode)return;
  return {v:1,mode:id.safeParse(row.mode).data??"unknown",partial:true,steps};
}

// One query per batch. SQLite projects only metadata, never whole refs or tool outputs.
export function evidence(db:Database,seqs:number[]){
  const result=new Map<number,SkillTrace>();
  if(!seqs.length||!db.query("SELECT 1 FROM sqlite_master WHERE name='chat_trace'").get())return result;
  const rows=db.query<Row,[string]>(`
    SELECT m.rowid seq,
      CASE WHEN json_valid(c.patches) THEN json_extract(c.patches,'$.flow') END flow,
      CASE WHEN json_valid(c.patches) THEN json_extract(c.patches,'$.context.mode') END mode,
      c.tools,
      (SELECT json_group_array(json_object('name',json_extract(j.value,'$.name'),
        'target', CASE json_extract(j.value,'$.name')
          WHEN 'use_skill' THEN json_extract(j.value,'$.args.id')
          WHEN 'skill_file' THEN json_extract(j.value,'$.args.id')
          WHEN 'run_skill' THEN json_extract(j.value,'$.args.skill')
          WHEN 'run_sma' THEN json_extract(j.value,'$.args.script') END,
        'failed',json_extract(j.value,'$.isError')))
       FROM json_each(CASE WHEN json_valid(m.refs) THEN m.refs ELSE '{}' END,'$.tools') j WHERE j.type='object') last
    FROM message m LEFT JOIN chat_trace c ON c.message_id=m.id AND c.thread_id=m.thread_id
    WHERE m.rowid IN (SELECT value FROM json_each(?1)) AND m.role='loop' ORDER BY c.id
  `).all(JSON.stringify(seqs));
  for(const row of rows){const trace=read(row);if(trace)result.set(row.seq,trace)}
  return result;
}
