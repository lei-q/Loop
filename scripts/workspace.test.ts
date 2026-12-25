import { expect,test } from "bun:test";
import { workspace,workForThread,materialName,mediaKind } from "../src/loop/workspace";
import type { ComputerTask, MessageView } from "../src/loop/api";
import type { Work } from "../src/loop/cycle";
import platforms from "../src/loop/platforms.json";
import icons from "../src/loop/appMarks.json";

test("each platform has a bundled mark",()=>{
  expect(Object.keys(icons).sort()).toEqual(platforms.map(a=>a.id).sort());
  expect(Object.values(icons).every(s=>s.startsWith("<svg")&&!/href|script/.test(s))).toBe(true);
});
test("files are keyed by full local reference, never guessed from a legacy name",()=>{
  const m=[
    {id:"1",at:1,role:"user",meta:{files:["x.png"],localFiles:["C:/a/x.png","C:/b/x.png"]}},
    {id:"2",at:2,role:"user",meta:{files:["old.csv"]}},
    {id:"3",at:3,role:"loop",text:"# 选题表\n\n示例"},
    {id:"4",at:4,role:"loop",text:"收到"}
  ] as MessageView[];
  const files=workspace(m,[],{"3":["D:/saved.docx"],unknown:["secret"]});
  expect(files.map(f=>f.name)).toEqual(["选题表.md","saved.docx","old.csv","x.png","x.png"]);
  expect(files[2].path).toBeUndefined();
  expect(workspace([],[])).toEqual([]);
});
test("a thread can own multiple drafts, no unbound work leaks into new chat",()=>{
  const all=["A","A","B",""].map((threadId,i)=>({id:String(i),threadId,title:"test",body:"正文",files:["cover.png"]} as Work));
  expect(workForThread(all,"")).toHaveLength(0);
  expect(workForThread(all,"","3")).toEqual([all[3]]);
  expect(workForThread(all,"A","2")).toEqual(all.slice(0,2));
  expect(workspace([],workForThread(all,"A"))).toHaveLength(4);
});

test("a saved short caption stays in its own workspace after handoff",()=>{
  const messages=[{id:"one",role:"loop",text:"早安。",at:1}] as MessageView[];
  expect(workspace(messages,[])).toHaveLength(0);
  expect(workspace(messages,[],{one:[]})[0].text).toBe("早安。");
  const queued=[{id:"work",creationThreadId:"author",threadId:"receipt"} as Work];
  expect(workForThread(queued,"author")).toEqual(queued);
  expect(workForThread(queued,"receipt")).toEqual(queued);
  expect(workForThread(queued,"other")).toEqual([]);
});

test("display friendly material names without changing local attachment paths",()=>{
  expect(materialName("选题封面-img_1234567890abcdef1.jpg")).toBe("选题封面.jpg");
  expect(materialName("img1797731762684-选题封面.jpg")).toBe("选题封面.jpg");
  expect(materialName("img123-甘露.jpg")).toBe("img123-甘露.jpg");
});

test("desktop-generated reports are available after reopening without a local cache",()=>{
  const messages=[{id:"receipt",role:"loop",text:"# 手机状态报告",at:5,meta:{localFiles:["/workspace/reports/手机状态报告.docx"]}}] as MessageView[];
  const files=workspace(messages,[]);
  expect(files.find(item=>item.path)?.name).toBe("手机状态报告.docx");
  expect(files.every(item=>item.message==="receipt")).toBe(true);
});

test("progress never becomes an output just because it is long or formatted",()=>{
  const messages=["进度".repeat(200),"## 执行步骤\n处理中","| 操作 | 次数 |\n|---|---|","```json\n{}\n```"]
    .map((text,i)=>({role:"loop",text,at:i,id:String(i)})) as MessageView[];
  expect(workspace(messages,[])).toHaveLength(0);
  expect(workspace(messages,[],{"1":[]})[0].message).toBe("1");
});

test("one report with historical versions, and only successful file receipts",()=>{
  const messages=["首版","修订"].map((body,i)=>({role:"loop",text:"# 素材报告\n"+body,id:String(i),at:i+2})) as MessageView[];
  const tasks=[
    {id:"a",status:"done",createdAt:1,result:"# 素材报告\n预览"},
    {id:"b",status:"done",createdAt:4,outputFiles:["D:/a/video.mp4","D:/a/video.mp4"]},
    {id:"c",status:"failed",createdAt:5,outputFiles:["D:/a/old.mp4"]},
    {id:"d",status:"done",createdAt:6,result:"已输出 D:/a/猜测.mp4"}
  ] as ComputerTask[];
  const files=workspace(messages,[],{},tasks);
  expect(files.map(i=>i.name)).toEqual(["video.mp4","素材报告.md"]);
  expect(files[1].message).toBe("1");
  expect(files[1].earlier?.map(i=>i.message??i.task)).toEqual(["0","a"]);
  expect(mediaKind("样片.MOV")).toBe("video");
  expect(mediaKind("封面.JPG")).toBe("image");
  expect(mediaKind("封面.jpg.txt")).toBeUndefined();
});
