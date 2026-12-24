import { z } from "zod";
import { keys, replay, xhsGuide, type XhsGuide } from "./domain";
const [file,candidate]=Bun.argv.slice(2);
if(!file)throw Error("请传入内部回归集 JSONL 路径，第二个可选参数是待验证的 xhs-guidance.json");
const schema=z.object({id:z.number().int(),question:z.string(),previous:z.string(),platform:z.string(),
  expected:z.enum([...keys,"skip"])});
const rows=(await Bun.file(file).text()).split(/\r?\n/).filter(Boolean).map(line=>schema.parse(JSON.parse(line)));
if(!rows.length)throw Error("回归集为空");
const entry=z.object({hint:z.string().min(1),phrases:z.array(z.string().min(2))}).strict();
const guide:XhsGuide=candidate?z.record(z.enum(keys as [typeof keys[number],...typeof keys[number][]]),entry)
  .parse(await Bun.file(candidate).json()):xhsGuide;
let pass=0,broken=0;
for(const row of rows){
  const before=replay(row,xhsGuide).route,after=replay(row,guide).route;
  if(after===row.expected)pass++;
  if(before===row.expected && after!==row.expected)broken++;
  if(after!==row.expected || before!==after)console.log("#"+row.id,before,"→",after,"期望",row.expected);
}
console.log("符合",pass,"/",rows.length,"退步",broken);
if(pass<rows.length)process.exitCode=1;
