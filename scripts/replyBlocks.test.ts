import {test,expect} from "bun:test";
import {replyBlocks,readableReply} from "../src/loop/replyBlocks";
import {workspace} from "../src/loop/workspace";
import type {MessageView} from "../src/loop/api";

const one=":::post\n标题：周末\n正文：\n看海。\n\n#海边 #周末\n:::";
const two=":::post\n标题：\n正文: 早安！\n:::";
test("each complete post is isolated, including tags and optional titles",()=>{
  const text=["两篇原稿",one,"中间的说明",two,"请确认：要改哪一篇？"].join("\r\n");
  expect(replyBlocks(text)).toEqual([
    {kind:"text",text:"两篇原稿"},
    {kind:"post",title:"周末",body:"看海。\n\n#海边 #周末"},
    {kind:"text",text:"中间的说明"},
    {kind:"post",title:"",body:"早安！"},
    {kind:"text",text:"请确认：要改哪一篇？"},
  ]);
  expect(readableReply(text)).not.toContain(":::");
  const files=workspace([{id:"x",at:1,role:"loop",text}] as MessageView[],[]);
  expect(files[0].name).toBe("周末.md");
  expect(files[0].text).toBe(readableReply(text));
});

test("normal replies, long documents, code samples and incomplete posts have no handoff",()=>{
  for (const text of ["# 选题\n"+"数据".repeat(200), "|标题|正文|\n|---|---|", "标题：例子\n正文：说明",
    "\x60\x60\x60md\n"+one+"\n\x60\x60\x60",one.slice(0,-3),":::post\n标题：测试\n正文：\n:::"]) {
    expect(replyBlocks(text).some(b=>b.kind==="post")).toBe(false);
  }
});
