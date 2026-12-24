import { useState } from "react";

// Keep unsubmitted edits in this window only. The base lets us detect an external edit.
type Entry<T> = { base:string; value:T };
const edits=new Map<string,Entry<unknown>>();
export function clearMissingEdits(prefix:string, ids:string[]){
  const current=new Set(ids.map(id=>prefix+id));
  let removed=0;
  for(const key of edits.keys())if(key.startsWith(prefix)&&!current.has(key)){edits.delete(key);removed++}
  return removed;
}
export function useEditBuffer<T>(key:string, original:T, revision=JSON.stringify(original)){
  const [,redraw]=useState(0);
  const saved=edits.get(key) as Entry<T>|undefined;
  const discard=()=>{edits.delete(key);redraw(n=>n+1)};
  const change=(value:T)=>{
    if(JSON.stringify(value)===JSON.stringify(original))edits.delete(key);
    else edits.set(key,{value,base:saved?.base??revision});
    redraw(n=>n+1);
  };
  return {value:saved?saved.value:original,changed:!!saved,conflict:!!saved && saved.base!==revision,change,discard};
}
