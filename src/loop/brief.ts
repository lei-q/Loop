import type { Assigned, TodayView, AccountView, DraftView } from "./api";

// A pair of snapshots can prove a crossing, but cannot identify a follower.
export function crossedTenThousand(a: AccountView) {
  const { followers, delta } = a;
  return followers != null && delta != null && followers >= 10_000 &&
    followers - delta >= 0 && followers - delta < 10_000;
}

// Only count the same question on the same account, from distinct visible names.
export function repeatedQuestion(replies: DraftView[]) {
  const groups = new Map<string, { handle: string; text: string; names: Set<string>; count: number }>();
  for (const reply of replies) {
    const comment = reply.context?.comment;
    if (reply.kind !== "reply" || !reply.accountId || reply.context?.needsSource ||
        typeof comment?.text !== "string" || typeof comment.user !== "string") continue;
    const text = comment.text.trim(), name = comment.user.trim();
    if (!name || name === "未知用户" || !/[?？]$/.test(text)) continue;
    const question = text.normalize("NFKC").replace(/\?+$/, "").trim();
    if (!question) continue;
    const key = JSON.stringify([reply.accountId, question]);
    const group = groups.get(key) ?? { handle: reply.handle, text, names: new Set<string>(), count: 0 };
    group.names.add(name);
    group.count++;
    groups.set(key, group);
  }
  const top = [...groups.values()].sort((a,b) => b.names.size - a.names.size)[0];
  return top && top.names.size >= 3 ? top : undefined;
}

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
  const milestone=accounts.find(a=>!issues.includes(a) && crossedTenThousand(a));
  const lead=issues[0] ?? milestone ?? hot ?? growing;
  const news=issues.length ? (issues[0].statusNote || "需要检查登录与执行状态") :
    milestone ? "粉丝到 1 万了，最新 "+milestone.followers!.toLocaleString()+" 位" :
    hot ? "互动涨得快，去看看评论吧" : growing ? "约 24 小时多了 "+growing.delta!.toLocaleString()+" 位粉丝" : "";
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
