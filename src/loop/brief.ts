import type { Assigned, TodayView, AccountView } from "./api";

export function attentionRank(a: AccountView) {
  if (a.status==="bad" || a.status==="paused") return 0;
  if (a.needsYou) return 1;
  if (a.status==="hot" || (a.delta ?? 0)<0) return 2;
  return 3;
}

export function dailyBrief(data: TodayView, total=data.accounts.length) {
  const { accounts, asks, drafts }=data;
  const issues=accounts.filter(a=>attentionRank(a)===0);
  const hot=accounts.find(a=>a.status==="hot" && !issues.includes(a));
  const growing=accounts.filter(a=>!issues.includes(a) && (a.delta??0)>0)
    .sort((a,b)=>b.delta!-a.delta!)[0];
  const lead=issues[0] ?? hot ?? growing;
  const news=issues.length ? (issues[0].statusNote || "需要检查登录与执行状态") :
    hot ? "互动增长较快，建议先看评论" : growing ? "近 24 小时涨粉 "+growing.delta!.toLocaleString() : "";
  const count=asks.length+drafts.length;
  const summary=total+" 个账号"+(total>accounts.length?"，其中 "+(total-accounts.length)+" 个仅在浏览器登录":"")+"。";
  const result=[
    data.done24h!=null ? "完成 "+data.done24h+" 项" : "",
    data.failed24h!=null ? "失败 "+data.failed24h+" 项" : "",
  ].filter(Boolean).join("，");
  return {lead,news,issues,summary,count,result,headline:summary+(lead?lead.handle+" "+news+"。":"")+
    (count?count+" 件事等你处理。":"暂无待办。")+(result?"过去 24 小时"+result+"。":"")};
}

export function activeWork(a?: Assigned) {
  const runs=(a?.upcoming??[]).filter(r=>r.status==="running");
  const oneOffs=(a?.oneOffs??[]).filter(r=>r.status==="running");
  const waiting=(a?.upcoming??[]).filter(r=>r.status==="waiting").length+
    (a?.oneOffs??[]).filter(r=>["asking","need_you"].includes(r.status)).length;
  return {runs,oneOffs,waiting,total:runs.length+oneOffs.length};
}

export function purpose(kind:string) {
  if(kind.includes("morning")) return "检查登录和平台通知，提前发现影响发布的问题。";
  if(kind.includes("reply")) return "跟进读者问题，需确认的回复会放到今天页。";
  if(kind.includes("stats")) return "更新粉丝和作品数据，给下一次复盘提供依据。";
  if(kind.includes("publish")) return "按排期提交内容，发布后还需核实公开状态。";
  if(kind.includes("warm")) return "浏览相关内容，了解同类账号和近期选题。";
  return "按已确认的任务安排执行，点开账号查看详情。";
}
