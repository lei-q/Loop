import { dateTimeLabel, type AccountDetail, type AccountView, type PhoneView, type TodayView, type RunView, type RunTask } from "./api";
import platforms from "./platforms.json";

export const views = { acct: "账号", phones: "手机", browser: "浏览器", apps: "App" } as const;
export type View = keyof typeof views;
export type Selection = { account?: string; phone?: string; app?: string };
export type Discussion = { askId?:string; routineAccounts?:string[]; threadId?:string; key: string; title: string; evidence: string; accountId?: string; prompt?: string };

export function packageOf(id: string) {
  return platforms.find(p => p.id === id)?.package ?? id.replace(/^app:/, "");
}

// A package can have multiple publishing surfaces (e.g. WeChat Channels and Moments).
// A binding is never proof that the app is installed or that this identity is active.
export function related(view: View, id: string | undefined, prev: Selection, accounts: AccountView[], phones: PhoneView[]): Selection {
  const byId = (key?: string) => accounts.find(a => a.id === key);
  const from = (a: AccountView) => ({ account: a.id, app: a.platform, phone: a.phoneId });
  if (view === "browser") return prev;
  if (view === "acct") {
    if (id && !byId(id)) return {account:id};
    const a = byId(id ?? prev.account) ?? accounts.find(x => x.platform === prev.app && x.phoneId === prev.phone)
      ?? accounts.find(x => x.platform === prev.app) ?? accounts.find(x => x.phoneId === prev.phone) ?? accounts[0];
    return a ? from(a) : prev;
  }
  const key = view === "apps" ? "app" : "phone";
  const value = id ?? prev[key] ?? (view === "apps" ? accounts[0]?.platform : phones[0]?.id);
  const list = accounts.filter(a => (key === "app" ? a.platform : a.phoneId) === value);
  const a = list.find(x => x.id === prev.account) ?? list.find(x => key === "app" ? x.phoneId === prev.phone : x.platform === prev.app) ?? list[0];
  return a ? from(a) : { [key]: value };
}

export function replyVersion(d:import("./api").DraftView){
  return JSON.stringify([d.accountId,d.phoneId,d.kind,d.createdAt,d.text,d.context]);
}

// A paused web task was explicitly parked. Only a decision or live handover needs attention.
export const webAttention=(w:{state:string})=>w.state==="waiting"||w.state==="held";
export function participation(data: Pick<TodayView, "asks" | "drafts">, web:readonly {state:string}[] = []) {
  const items = [...data.asks, ...data.drafts];
  const accounts = new Map<string, number>(), phones = new Map<string, number>();
  for (const item of items) {
    if (item.accountId) accounts.set(item.accountId, (accounts.get(item.accountId) ?? 0) + 1);
    if (item.phoneId) phones.set(item.phoneId, (phones.get(item.phoneId) ?? 0) + 1);
  }
  return { total: items.length + web.filter(webAttention).length, accounts, phones };
}

// Only one explicit, absolute follower target is comparable to the current total.
export function followerProgress(goal:string | undefined, followers:number | null) {
  if (!goal || followers == null || !Number.isSafeInteger(followers) || followers < 0) return null;
  const text = goal.normalize("NFKC").replace(/\s+/g, "");
  if (/新增|净增|涨粉|每月|每周|每天|增长|增量|%|[\d万千粉丝][-~至到]\d/.test(text)) return null;
  // Match whole values only. An unsupported unit or malformed number must not
  // turn into a shorter, apparently achieved goal.
  const targets = /(粉丝数?)?(目标[为是]?|达到|做到|涨到|到|突破)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(万|千)?(个?粉丝?)?(?=$|,(?!\d)|[。;、!)])/g;
  const matches = [...text.matchAll(targets)].filter(([,prefix,verb,,,suffix]) => prefix || (suffix && verb !== "到"));
  if (matches.length !== 1) return null;
  const [,,,amount,scale] = matches[0];
  const target = Number(amount.replace(/,/g,"")) * (scale==="万" ? 10000 : scale==="千" ? 1000 : 1);
  if (!Number.isSafeInteger(target) || target <= 0) return null;
  const rounded = (followers / target * 100).toFixed(1);
  const percent = rounded==="100.0" && followers!==target ? (followers<target ? "<100%" : ">100%") : rounded+"%";
  return { followers, target, remaining:target - followers, percent };
}

export function goalProgress(goal:string | undefined, followers:number | null) {
  const value = followerProgress(goal, followers);
  return value ? "粉丝目标进度 " + value.percent : "";
}

export function featured(d: AccountDetail) {
  const posts=d.snapshot?.posts ?? [];
  return d.vsUsual?.map((p,i)=>({...p,index:i,title:p.title || posts[i]?.title || "未命名内容"}))
    .filter(p=>p.ratio!=null).sort((x,y)=>y.ratio!-x.ratio!)[0];
}

export function postDiscussion(d:AccountDetail, i:number): Discussion {
  const a=d.account!, post=d.snapshot!.posts[i], ratio=d.vsUsual[i]?.ratio;
  return {key:["post",a.id,d.snapshot!.at,i].join(":"),accountId:a.id,title:a.handle+" · "+(post.title||"未命名内容"),
    evidence:[when(d.snapshot!.at)+" 采集","赞 "+(post.likes??"未知"),"藏 "+(post.saves??"未知"),"评论 "+(post.comments??"未知"),
      ratio!=null && "赞评藏为其余内容中位数的 "+ratio+" 倍",d.persona?.goal && "运营目标 "+d.persona.goal,
      ...d.runs.slice(-3).map(x=>when(x.startedAt ?? x.plannedAt)+" "+x.skillId+" "+workStatus(x))].filter(Boolean).join(" · ")};
}

export function report(data: TodayView) {
  const known = data.accounts.filter(a => a.delta != null);
  const total = known.reduce((sum, a) => sum + a.delta!, 0);
  const progress = data.accounts.filter(a=>goalProgress(a.goal,a.followers));
  const growing = known.filter(a => a.delta! > 0).length;
  const issues = data.accounts.filter(a => ["bad", "paused"].includes(a.status));
  const top = known.filter(a => a.delta! > 0).sort((a,b) => b.delta! - a.delta!)[0];
  const coverage = known.length === data.accounts.length ? "全部 " + known.length : known.length + " / " + data.accounts.length;
  return [
    known.length ? coverage + " 个账号有可比数据，较约 24 小时前" + (total ? (total > 0 ? "净增 " : "净减 ") + Math.abs(total).toLocaleString() + " 位粉丝" : "粉丝总数持平") + "。"
      : data.accounts.length + " 个账号还没有可比较的粉丝快照。",
    growing ? growing + " 个账号增长，" + top!.handle + " 增加 " + top!.delta!.toLocaleString() + "。" : "",
    progress.length ? progress[0].handle+" "+goalProgress(progress[0].goal,progress[0].followers)+"。" : "",
    issues.length ? issues.length + " 个账号异常或暂停，其中 " + issues[0].handle + " " + (issues[0].statusNote || "需检查") + "。" : "",
  ].join("");
}

export function normalizeToday(data: TodayView): TodayView {
  const counts = participation(data);
  return { ...data, sentence: report(data), accounts: data.accounts.map(a => ({
    ...a, needsYou: counts.accounts.get(a.id) ?? 0, statusNote: a.statusNote?.replace("接管中", "建议关注评论") ?? "",
  })) };
}

const labels: Record<string, string> = {
  queued: "已安排", running: "执行中", yielded: "已让路，等待继续", waiting: "等待人工处理", failed: "执行失败",
  done: "已完成", cancelled: "已取消", canceled: "已取消", stopped: "已停止", paused: "已暂停",
};
export function workStatus(r: Pick<RunView, "skillId" | "status"> & Partial<Pick<RunTask, "held" | "blocked">>) {
  if (r.held) return "已暂停";
  if (r.blocked) return r.blocked;
  if ("recovered" in r && r.recovered) return "已恢复 · 可复盘异常步骤";
  if (r.skillId.endsWith(".publish")) {
    if (r.status === "done") return "执行完成 · 待核实公开";
    if (r.status === "queued") return "待发布";
    if (r.status === "running") return "发布中";
  }
  return labels[r.status] ?? r.status;
}
export function when(time: number | null | undefined) {
  return dateTimeLabel(time);
}
// A later change to a recurring job must not relabel earlier runs.
export type Origin = { thread:string; at:number };
export function originAt(history:Origin[], time=Infinity) {
  return history.find(x=>x.at<=time)?.thread;
}
function origins(key:string):Origin[] {
  try {
    const value=JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
export function workOrigin(id:string, time?:number) {
  return originAt(origins("loop.origin."+id),time);
}
export function recordOrigin(id:string,thread:string,at:number) {
  const key="loop.origin."+id;
  localStorage.setItem(key, JSON.stringify([{thread,at},...origins(key)]));
}
export function forgetOrigins(thread:string, destination="") {
  for(const k of Object.keys(localStorage)) {
    if(!k.startsWith("loop.origin.")) continue;
    const items=origins(k);
    if (!items.some(x=>x.thread===thread)) continue;
    // Keep a gap so deleting a topic doesn't transfer its runs to an older topic.
    localStorage.setItem(k,JSON.stringify(items.map(x=>x.thread===thread ? {...x,thread:destination} : x)));
  }
}

export function readSession<T>(key: string, fallback: T): T {
  try { return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; }
}
