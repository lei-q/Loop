import type {Asset,Store} from "./domain";

// No prompt, Markdown or code is evaluated here. The checks are structural,
// and the reviewer records the independently tested behavior before approval.
export function checkChange(original:string,body:string) {
  original=original.replaceAll("\r\n","\n");
  body=body.replaceAll("\r\n","\n");
  const missing=(regex:RegExp)=>[...new Set(original.match(regex)??[])].filter(x=>!body.includes(x));
  const fail:string[]=[];
  if(!body.trim()||body.length>60000||body.trim()===original.trim())fail.push("需要有效改动，最多 60,000 字符");
  const header=original.match(/^---\r?\n[\s\S]*?\r?\n---/);
  if(header&&!body.startsWith(header[0]))fail.push("本地候选需保留技能元数据");
  if(missing(/references\/[\w./-]+\.md/g).length)fail.push("缺少原有参考文件");
  const variables=/\{\{[^{}\r\n]+\}\}|\$\{[\w.-]+\}/g;
  if(missing(variables).length)fail.push("缺少原有变量");
  if((body.match(variables)??[]).some(x=>!original.includes(x)))fail.push("不能添加未定义的变量");
  if(/^(?:<<<<<<<|=======|>>>>>>>)|BEGIN .*PRIVATE KEY|Bearer\s+[\w.-]{16,}/mi.test(body))fail.push("包含未解决的冲突或疑似凭据");
  return fail;
}

export function localHead(s:Store,asset:Asset):Asset {
  return s.assets?.filter(x=>x.id===asset.id&&x.base===asset.rev).at(-1)??asset;
}
