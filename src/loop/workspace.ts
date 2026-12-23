import type { MessageView } from "./api";
import { readableReply } from "./replyBlocks";
import type { Work } from "./cycle";

export const leaf = (p:string) => p.split(/[\\/]/).pop() || p;
export const materialName = (path:string) => leaf(path).replace(/^img\d{13}-/, "").replace(/-img_[a-f0-9]{16,}(?=\.jpg$)/i, "");
export const isDocument = (t:string) => t.trim().length >= 150 || /^#{1,4}\s/m.test(t) || /^\|.+\|\s*$/m.test(t) || /^```/m.test(t);
export function docFileName(text: string, now = new Date()) {
  const h = text.match(/^\s{0,3}#{1,4}\s+(.+)$/m)?.[1] ?? "";
  const clean = h.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/[#*`_~]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  const pad = (n:number) => String(n).padStart(2,"0");
  const stamp = [now.getFullYear(),pad(now.getMonth()+1),pad(now.getDate()),"-",pad(now.getHours()),pad(now.getMinutes())].join("");
  return (clean || "Loop 文档 "+stamp)+".md";
}
export type Item = {name:string; id:string; origin:"你"|"Loop"|"素材"; at:number; path?:string; text?:string; message?:string; work?:Work; index?:number};

export function workForThread(all:Work[],thread:string,link?:string) {
  return all.filter(w=>w.threadId ? !!thread && (w.threadId===thread || w.creationThreadId===thread) : !!link && w.id===link);
}
export function workspace(messages:MessageView[], works:Work[], saved:Record<string,string[]>={}) {
  const files=new Map<string,Item>();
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
      if(isDocument(text)||Object.prototype.hasOwnProperty.call(saved,m.id)){
        const id="doc:"+m.id;
        files.set(id,{...base,id,name:docFileName(text,new Date(m.at)),text,origin:"Loop"});
      }
      for(const p of exports){
        const id="path:"+p;
        files.set(id,{...base,id,name:leaf(p),path:p,origin:"Loop"});
      }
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
