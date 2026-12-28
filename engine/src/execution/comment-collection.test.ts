import assert from "node:assert/strict";
import { test } from "node:test";
import { CommentCollection } from "./comment-collection.ts";
import type { Observation } from "./loop.ts";

const base: Observation = {
  package:"com.ss.android.ugc.aweme", activity:"Video", inputFocused:false,
  fingerprint:null, composerText:null, texts:["评论"], pageKind:null,
};

test("抖音评论按作者和原文去重，不能用主评样本冒充全量", () => {
  const c = CommentCollection.forTask("读取全部评论")!;
  for (const [i, title] of ["第一条", "第二条", "第二条"].entries()) {
    c.observe({...base,rankedScreen:{kind:"评论",rows:[{title,author:"同名",likes:""}]}}, i);
  }
  assert.match(c.evidence,/逐屏记录 2 条.*第一条.*第二条/s);
  assert.ok(c.missing);
});

test("其他应用只保留可靠列表中的评论候选行，拒绝串页、缺少证据和写入目标", () => {
  for (const pkg of ["com.sina.weibo","com.facebook.katana","com.zhiliaoapp.musically"]) {
    const c = CommentCollection.forTask("只读采集评论原文")!;
    const observe = (page:string, reliable:boolean, text:string) =>
      c.observe({...base,package:pkg,list:{items:[{title:"用户",texts:["用户",text,"Reply"]}],headers:[],reliable,page}},1);
    observe("帖子",false,"不可靠");
    observe("帖子",true,"正文");
    observe("其他",true,"其他文章");
    assert.match(c.evidence,/正文/);
    assert.doesNotMatch(c.evidence,/不可靠|其他文章/);
    assert.ok(c.missing);
  }
  assert.equal(CommentCollection.forTask("逐条发送评论"),undefined);
  assert.equal(CommentCollection.forTask("只看评论数并记录"),undefined);
});
