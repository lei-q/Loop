import type { ComputerTask, MessageView } from "./api";
import { readableReply, replyBlocks } from "./replyBlocks";
import type { Work } from "./cycle";

export const leaf = (p:string) => p.split(/[\\/]/).pop() || p;
export const materialName = (path:string) => leaf(path).replace(/^img\d{13}-/, "").replace(/-img_[a-f0-9]{16,}(?=\.jpg$)/i, "");
// Ordinary replies (including long status updates and code) are not deliverables.
export const isDocument = (t:string) => /^#\s+\S/.test(t.trim()) || replyBlocks(t).some(b=>b.kind==="post");
export function mediaKind(name:string) {
  if (/\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i.test(name)) return "image";
  if (/\.(mp4|mov|webm|m4v|mkv|3gp)$/i.test(name)) return "video";
}
export function docFileName(text: string, now = new Date()) {
  const h = text.match(/^\s{0,3}#{1,4}\s+(.+)$/m)?.[1] ?? "";
  const clean = h.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/[#*`_~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  const pad = (n:number) => String(n).padStart(2,"0");
  const stamp = [now.getFullYear(),pad(now.getMonth()+1),pad(now.getDate()),"-",pad(now.getHours()),pad(now.getMinutes())].join("");
  return (clean || "Loop 文档 "+stamp)+".md";
}
export type Item = {name:string; id:string; origin:"你"|"Loop"|"素材"; at:number; path?:string; text?:string; message?:string; work?:Work; index?:number; task?:string; earlier?:Item[]};

export function workForThread(all:Work[],thread:string,link?:string) {
  return all.filter(w=>w.threadId ? !!thread && (w.threadId===thread || w.creationThreadId===thread) : !!link && w.id===link);
}
export function workspace(messages:MessageView[], works:Work[], saved:Record<string,string[]>={}, tasks:ComputerTask[]=[]) {
  const files=new Map<string,Item>();
  const editions = new Map<string, Item>();
  function addDocument(item:Item,pinned=false) {
    const title=item.text?.match(/^#\s+(.+)$/m)?.[1].trim();
    if(!pinned && title) {
      const prior=editions.get(title);
      if(prior){
        if(item.task && prior.text===item.text)return;
        files.delete(prior.id);
        const [latest,older]=prior.at>item.at ? [prior,item] : [item,prior];
        item={...latest,earlier:prior.text===item.text ? prior.earlier :
          [{...older,earlier:undefined},...prior.earlier??[]].sort((a,b)=>b.at-a.at)};
      }
      editions.set(title,item);
    }
    files.set(item.id,item);
  }
  for(const m of messages) {
    const base={at:m.at,message:m.id};
    if(m.role==="user"){
      const paths=m.meta?.localFiles;
      (paths?.length?paths:m.meta?.files||[]).forEach((p,i)=>{
        const id=paths?.length?"path:"+p:"attachment:"+m.id+":"+i;
        files.set(id,{...base,id,name:leaf(p),path:paths?.length?p:undefined,origin:"你"});
      });
    } else {
      const exports=[...(m.meta?.localFiles ?? []), ...(saved[m.id] ?? [])];
      const text=readableReply(m.text);
      const pinned=Object.prototype.hasOwnProperty.call(saved,m.id);
      if(pinned || (!exports.length && !m.action && isDocument(m.text))){
        const id="doc:"+m.id;
        const name=docFileName(text,new Date(m.at));
        addDocument({...base,id,name,text,origin:"Loop"},pinned);
      }
      for(const p of exports){
        const id="path:"+p;
        const report=/^# 手机状态报告\s/.test(text) && /^手机状态报告-.*\.(docx|md)$/i.test(leaf(p));
        const source=report?text.replace(/\n\n(?:Word|Markdown) 文件已保存到电脑，可在话题工作区打开。$/,"")
          :saved[m.id]?.includes(p)?text:undefined;
        files.set(id,{...base,id,name:leaf(p),path:p,text:source,origin:"Loop"});
      }
    }
  }
  for(const task of tasks) {
    if(task.status!=="done") continue;
    const at=task.endedAt??task.createdAt;
    const report=task.result?.trim();
    if(!task.outputFiles?.length && report && /^#\s+\S/.test(report)){
      addDocument({id:"report:"+task.id,task:task.id,at,text:report,name:docFileName(report,new Date(at)),origin:"Loop"});
    }
    for(const path of task.outputFiles??[]){
      const id="path:"+path;
      if((files.get(id)?.at??-1) <= at) files.set(id,{id,at,task:task.id,name:leaf(path),path,origin:"Loop"});
    }
  }
  for(const work of works) {
    const at=work.updatedAt;
    if(work.body){
      const id="work:"+work.id;
      files.set(id,{id,at,name:(work.title||work.topic)+".md",text:[work.title,work.body,work.tags].filter(Boolean).join("\n\n"),work,origin:"Loop"});
    }
    work.files.forEach((name,index)=>{
      const id="media:"+work.id+":"+index;
      files.set(id,{id,at,work,index,name:materialName(name),origin:"素材"});
    });
  }
  return [...files.values()].sort((a,b)=>b.at-a.at);
}
