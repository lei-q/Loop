import { expect, test } from "bun:test";
import { originAt, followerProgress, goalProgress, normalizeToday, packageOf, participation, related, report, workStatus } from "../src/loop/operations";
import type { AccountView, PhoneView, TodayView } from "../src/loop/api";

const accounts = [
  {id:"one", platform:"xhs", phoneId:"A", handle:"甲", delta:5, status:"ok", needsYou:99},
  {id:"two", platform:"xhs", phoneId:"B", handle:"乙", delta:-2, status:"bad"},
  {id:"three", platform:"douyin", phoneId:"B", handle:"丙", delta:0, status:"ok"},
  {id:"four", platform:"douyin", phoneId:"C", handle:"丁", delta:null, status:"ok"},
] as AccountView[];
const phones = ["A","B","C","D"].map(id=>({id})) as PhoneView[];
const today = {
  accounts,
  asks:[{accountId:"one",phoneId:"A"},{accountId:null,phoneId:"B"}],
  drafts:[{accountId:"one",phoneId:"A"},{accountId:"three",phoneId:"B"}],
} as TodayView;

test("pending count uses the same open items for accounts, devices and total",()=>{
  const data=normalizeToday(today);
  expect(data.accounts.map(a=>a.needsYou)).toEqual([2,0,1,0]);
  expect(participation(data).total).toBe(4);
  expect(participation(data).phones.get("B")).toBe(2);
  expect(participation({...data,drafts:[]}).total).toBe(2);
  expect(today.accounts[0].needsYou).toBe(99);
});
test("missing data, losses and zero do not count as growth",()=>{
  expect(report(today)).toContain("3 / 4");
  expect(report(today)).toContain("净增 3");
  expect(report(today)).toContain("1 个账号增长");
  expect(report({...today,accounts:accounts.slice(3)})).toContain("没有可比较");
});
test("keep a particular app instance across view changes, including on a shared device",()=>{
  let s=related("acct","two",{},accounts,phones);
  expect(related("apps",undefined,s,accounts,phones)).toEqual({account:"two",app:"xhs",phone:"B"});
  s=related("apps","douyin",s,accounts,phones);
  expect(related("phones",undefined,s,accounts,phones).account).toBe("three");
  expect(related("phones","C",s,accounts,phones).account).toBe("four");
  expect(related("phones","D",s,accounts,phones)).toEqual({phone:"D"});
  expect(packageOf("app:com.example")).toBe("com.example");
  expect(packageOf("xhs")).toBe("com.xingin.xhs");
});
test("earlier results keep the correct delegation even after an adjustment",()=>{
  const history=[{at:200,thread:"new"},{at:100,thread:"old"}];
  expect(originAt(history)).toBe("new");
  expect(originAt(history,150)).toBe("old");
  expect(originAt(history,50)).toBeUndefined();
});
test("goal progress requires a concrete follower target and a measured value",()=>{
  expect(goalProgress("半年做到 1 万粉",5000)).toContain("50.0%");
  expect(goalProgress("粉丝达到10万",86400)).toContain("86.4%");
  expect(goalProgress("每月涨粉1万",5000)).toBe("");
  expect(goalProgress("半年做到 1 万粉",null)).toBe("");
});
test("follower goals distinguish zero, remaining, achieved and exceeded totals",()=>{
  expect(followerProgress("本季度粉丝达到 10 万",86400)).toEqual({followers:86400,target:100000,remaining:13600,percent:"86.4%"});
  expect(followerProgress("粉丝达到 10,000，优先教程",0)?.percent).toBe("0.0%");
  expect(followerProgress("做到 １.２ 万粉丝",12000)?.remaining).toBe(0);
  expect(followerProgress("粉丝达到 1 千",1200)).toEqual({followers:1200,target:1000,remaining:-200,percent:"120.0%"});
  expect(followerProgress("粉丝达到10万",99999)?.percent).toBe("<100%");
});
test("ambiguous or incomplete goals never produce a progress bar",()=>{
  for (const goal of ["粉丝达到10亿","粉丝达到10,00","粉丝达到10%","新增粉丝达到2万","粉丝达到1万至2万",
    "粉丝达到1万，粉丝达到2万","粉丝达到0","达到10万播放","每天做到1千粉","目前不到1万粉"]) {
    expect(followerProgress(goal,15000)).toBeNull();
  }
});
test("execution status never implies a verified public post",()=>{
  expect(workStatus({skillId:"xhs.publish",status:"queued"})).toBe("待发布");
  expect(workStatus({skillId:"xhs.publish",status:"done"})).toContain("待验证");
  expect(workStatus({skillId:"xhs.reply_comments",status:"failed"})).toBe("执行失败");
  expect(workStatus({skillId:"xhs.publish",status:"queued",held:true})).toBe("已暂停");
});
