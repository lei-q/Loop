import { CycleCard,desktop } from "./ui/CycleCard";
import { RoutineTable } from "./routines/Panel";
import { browser } from "./browser";
import { trackBatch } from "./sounds/useSounds";
import { planTime, publishLabel } from "./publishTime";
import React, { lazy, Suspense } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { DistributionCopy, SpaceAccount, SpaceManifest, SpaceProps } from "../../spaces/sdk";
import type { Ctx } from "./LoopApp";
import { loop, snapshots, type AccountView } from "./api";
import { avatarSrc, platformSrc, platformName } from "./ui/Platform";
import { cycle, phase, type Work } from "./cycle";
import { select } from "./pages/chatStore";
import { invoke } from "./transport";
import { conversationBridge } from "./conversationBridge";
import { useAssets } from "./ui/Files";
import { readerApi, openReader, cite } from "./creativeBridge";
import { recordingBridge } from "./recordingBridge";
import { meetingBridge } from "./meetingBridge";
import { aigcBridge } from "./aigcBridge";

const entries = import.meta.glob<{ default: React.ComponentType<SpaceProps> }>("../../spaces/*/index.tsx");
const manifests = import.meta.glob<SpaceManifest>("../../spaces/*/space.json", { eager: true, import: "default" });
const modules = new Map(Object.values(manifests).map(m => [m.id, {
  manifest: m, Page: lazy(entries[`../../spaces/${m.id}/index.tsx`]),
}]));

// 原先独立空间的隐藏标记只迁移一次；此后所有空间共用宿主设置。
export async function spaceCatalog() {
  const { catalog, installed } = await loop.spaces();
  let visible = installed;
  for (const { id } of catalog) {
    const key = `loop.space.${id}.hidden`;
    if (localStorage.getItem(key)) {
      visible = await loop.setSpace(id, false);
      localStorage.removeItem(key);
    }
  }
  return {
    catalog: catalog.filter(s => modules.has(s.id)).map(s => ({ ...s, iconPath: modules.get(s.id)?.manifest.iconPath })),
    installed: visible.filter(id => modules.has(id)),
  };
}

function recordFor(w:Work) {
  return {
    distribution:w.distribution, platform:w.platform, accountId:w.accountId, threadId:w.threadId, taskId:w.taskId!,
    label:[platformName(w.platform),w.handle,w.title||w.topic].join(" · "), submittedAt:w.submittedAt??w.updatedAt,
    failure:w.state==="failed" ? w.error||"未能发布，请核对平台记录" : undefined,
    submitted:w.submittedAt!=null, verification:w.verification, fingerprint:"",
  };
}

const publish: Omit<NonNullable<SpaceProps["publish"]>, "openThread"> = {
  async pickMedia() {
    const files = await open({ multiple: true, filters: [{ name: "图片或视频", extensions: ["jpg", "jpeg", "png", "webp", "mp4", "mov"] }] });
    return files ?? [];
  },
  preview:loop.localMediaPreview,
  planTime, publishLabel,
  scheduled: [],
  schedule: loop.schedulePosts,
  cancelSchedule: loop.cancelScheduledPost,
  check: loop.checkPost,
  submit: loop.publishPost,
  trackBatch,
  async status({ threadId, taskId }) {
    const task = (await loop.errands(threadId)).find(t => t.id === taskId);
    if (!task) throw new Error("未找到任务，请在对话中核实");
    return { state: task.status, detail: task.error || task.result || task.question?.text || "" };
  },
};

class SpaceError extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(error: unknown) {
    console.error("space render failed", error);
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p className="page">空间加载失败，请检查空间版本后重新打开。</p> : this.props.children;
  }
}

export function SpaceHost({ id, ctx, accounts, tab, tick, chatDraft }: {
  chatDraft?:NonNullable<SpaceProps["adapt"]>["chatDraft"]; id: string; ctx: Ctx; accounts: AccountView[]; tab?: string; tick: number;
}) {
  const received=useAssets().filter(a=>a.id);
  const {data:web}=ctx.browser;
  const module = modules.get(id);
  if (!ctx.installed.includes(id)) return <p>请先安装此空间。</p>;
  if (!module) return <p className="page">此版本未包含该空间。</p>;
  const { Page, manifest } = module;
  const { capabilities } = manifest;
  const props: SpaceProps = { manifest, tab, revision: tick, toast: ctx.toast, refresh: ctx.refresh };
  props.badge = count => ctx.spaceBadge?.(id, count);
  if (id === "recording" && capabilities.includes("recording")) props.recording = recordingBridge(ctx);
  if (id === "meeting" && capabilities.includes("meeting")) props.meeting = meetingBridge;
  if (id === "aigc" && capabilities.includes("aigc")) props.aigc = aigcBridge(received);
  if (id === "creative" && capabilities.includes("creative")) props.creative = {
    ...readerApi(ctx.toast),
    received:{count:received.length,open:()=>ctx.files("",{mode:"inbox"})},
    openReader,
    cite: (text,images) => cite(ctx.openChat,text,images),
    platformIcon: platformSrc,
    settings: () => ctx.go({page:"settings",tab:"feishu"}),
    related(item){
      // chatStore records the association only after a conversation gets a thread.
      const prefix="loop.topic.creative/";
      return Object.keys(sessionStorage).flatMap(key=>{
        if(!key.startsWith(prefix)||!key.slice(prefix.length).split("/").includes(encodeURIComponent(item.id)))return [];
        const thread=sessionStorage.getItem(key);
        if(!thread)return [];
        const work=ctx.today?.cycle?.work.find(w=>w.creationThreadId===thread||w.threadId===thread);
        const name=work? (work.title||work.topic)+" · "+phase[work.state] : "创意讨论 · "+key.slice(prefix.length).split("/").length+" 条灵感";
        return [{title:name,open:()=>{select(thread);ctx.openChat()}}];
      });
    },
    discuss(items) {
      ctx.openChat({
        key: "creative/" + items.map(i=>encodeURIComponent(i.id)).join("/"),
        title: "创意橱窗 · " + items.length + " 条灵感",
        evidence: items.map((i,n)=>[String(n+1)+". "+(i.note || "仅收录链接"),
          ...(i.info?.title ? ["网页摘录 " + JSON.stringify(i.info.title)] : []),
          ...(i.info?.repository ? [(i.info.skill ? "Skill · " : "") + "GitHub " + i.info.repository] : []),
          ...i.links].join("\n")).join("\n\n"),
        prompt: "参考这些灵感，提出三个不同的原创选题。请说明借鉴了什么，未读取的链接不要推测正文。",
      });
    },
  };
  if (id === "business" && capabilities.includes("conversation")) props.conversation = conversationBridge(ctx);
  if (id === "business" && capabilities.includes("conversation")) props.assistant = {
    draftReply: (screen, previous, managed, direction) => invoke("loop_business_draft", { screen, previous, managed, ...direction }),
  };
  if(capabilities.includes("insights"))props.insights={
    async submit(account,key,kind,title,evidence){const work=await cycle.signal(id,account,key,kind,title,evidence);ctx.refresh();return {id:work.id,state:work.state}},
    today:row=>ctx.go({page:"today",focus:row?"desktop-row-"+row:"participate"}),
    scheduleId:ctx.nav.task?.kind==="schedule"?ctx.nav.task.id:undefined,
    verification:id==="broadcast"?ctx.today?.cycle?.work.filter(w=>w.state==="verify").map(w=>({
      taskId:w.taskId,card:<div key={w.id} id={"verify-"+w.id} data-row={w.taskId??w.id}><CycleCard w={w} actions={desktop(ctx)}/></div>
    })):undefined,
    discuss:(scope,title,evidence)=>ctx.openChat({key:id+"."+scope+"."+title,title,evidence,
      ...(Array.isArray(scope)?{routineAccounts:scope}:{accountId:scope})}),
  };
  if (id === "ops" && props.insights && tab === "work") {
    const ids = ctx.nav.workIds ?? [];
    const items = ctx.today?.cycle?.work.filter(w => ids.includes(w.id)) ?? [];
    props.insights.work = <div className="op-stack">
      {items.length !== ids.length && <p role="status">部分工作已移出今天的记录，请返回查看最新进展。</p>}
      {items.map(w => <CycleCard key={w.id} w={w} actions={{ ...desktop(ctx), expanded: true }}/>)}
    </div>;
  }
  if(capabilities.includes("monitor"))props.monitor={
    trace: ctx.trace,
    reviews:ctx.today?.cycle?.reviews??[],
    plans:ctx.today?.cycle?.plans??[],
    async configure(settings){
      const plan=await cycle.plan(settings);
      ctx.refresh();
      return plan;
    },
  };
  if(capabilities.includes("adapt")){
    const approved=ctx.today?.cycle?.work.filter(w=>w.state==="approved")??[];
    props.adapt={
      rewrite: input => invoke("loop_broadcast_rewrite", { input }),
      sourceAccountId:ctx.nav.sourceAccountId,
      sourceRevision:ctx.nav.sourceRevision,
      workId:ctx.nav.workId,
      chatDraft:id==="broadcast"?chatDraft:undefined,
      approved:approved.map(({id,accountId,title,revision})=>({id,accountId,title,revision})),
      async load(id){
        const w=approved.find(v=>v.id===id);
        if(!w)throw Error("审核版本已变更");
        const {title,body,tags,files,revision}=await cycle.seed(w);
        return {title,body,tags,files,revision};
      }
    }
  }
  if (capabilities.includes("devices")) props.devices = ctx.phones.map(({ id, name, region, running, next }) => ({ id, name, region, running, next }));
  if (capabilities.includes("analytics")) props.analytics = {
    live: loop.live,
    posts: () => snapshots.posts(ctx.today),
    async distributions() {
      // The Today board omits older reviews. Read full histories only on demand.
      const histories = await Promise.all(accounts.map(a => cycle.history(a.id)));
      const work = histories.flat().filter(w => w.space === "broadcast" && w.taskId && w.submittedAt != null);
      const byId = new Map(work.map(w => [w.id, w]));
      const copies = new Map<string, DistributionCopy>();
      for (const w of work) {
        // Older approved drafts have a parent relationship but no distribution id.
        const root = byId.get(w.parent || w.id);
        const original = w.distribution ?? {
          id: "legacy:" + (w.parent || w.id), title: root?.title || root?.topic || w.title || w.topic,
        };
        const latest = w.metrics.reduce<(typeof w.metrics)[number] | undefined>(
          (last, m) => !last || m.at > last.at ? m : last, undefined);
        copies.set(w.taskId!, {
          original, taskId: w.taskId!, platform: w.platform, handle: w.handle, title: w.title,
          submittedAt: w.submittedAt!, pendingVerification: w.state === "verify", metrics: latest,
        });
      }
      // Standalone web receipts have no cycle work. Account-level samples cannot be
      // attributed to individual posts, so leave their engagement unknown.
      for (const r of web?.results ?? []) {
        if (!r.distribution || copies.has(r.task) || !web?.bindings.some(b => b.standalone && b.id === r.binding)) continue;
        copies.set(r.task, {
          original: r.distribution, taskId: r.task, platform: r.platform, handle: r.handle, title: r.title,
          submittedAt: r.submittedAt, pendingVerification: !r.link,
        });
      }
      return [...copies.values()];
    },
  };
  if (capabilities.includes("calendar")) props.calendar = from => snapshots.calendar(ctx.today, from);
  if (capabilities.includes("comments")) {
    const reviewed = (id:string, source?:import("../../spaces/sdk").LiveComment) => {
      const draft=ctx.today?.drafts.find(d=>d.id===id && d.kind==="reply");
      const comment=draft?.context?.comment;
      if(!draft || !source || source.draftId!==id || source.reply!==draft.text ||
        source.text!==comment?.text || source.user!==comment?.user || draft.context?.needsSource){
        throw Error("请在今天核对原评论和最新回复");
      }
      return draft;
    };
    props.comments={
      send:(id,text,source)=>{
        const d=reviewed(id,source);
        if(text!==undefined&&!text.trim())throw Error("请先填写回复");
        return loop.sendDraft(d,text??d.text);
      },
      drop:(id,source)=>loop.dropDraft(reviewed(id,source))
    };
  }
  if (capabilities.includes("skills")) props.skills = { list: () => loop.skills(id), run: loop.runSkillNow };
  if (capabilities.includes("tasks")) props.tasks = { create: ctx.newTask, routines: id==="ops"?<RoutineTable ctx={ctx}/>:undefined };
  if (capabilities.includes("navigation")) props.navigation = {
    distribution:ctx.installed.includes("ops") ? id=>ctx.go({page:"space",id:"ops",tab:"content:"+id}) : undefined,
    calendarItem:item=>ctx.go({page:"today",focus:"progress",task:{kind:item.targetKind??"content",id:item.targetId??"",item}}),
    account: (id, tab, title) => ctx.go({ page: "acct", id, tab, focus:title?"post:"+title:undefined }), previewPhone: ctx.pip,
  };
  if (capabilities.includes("accounts")) {
    props.accounts = accounts.map(a => ({
      publishRoute: web?.publishRoutes?.[a.id],
      browser: web?.bindings.filter(b=>b.valid && b.handle===a.handle && b.platform===a.platform && b.accountId===a.id)
        .map(b=>({id:b.id,identity:b.identity,global:!!web.sites.find(s=>s.id===a.platform)?.global,samples:b.samples}))[0],
      country: a.country, publishZone: a.publishZone || ctx.phones.find(p => p.id === a.phoneId)?.timezone,
      followersAt:a.followersAt,comparedAt:a.comparedAt,goal:a.goal,topic:a.topic ?? "",
      phoneId: a.phoneId, personaId: a.personaId, personaName: a.personaName, followers: a.followers, delta: a.delta,
      status: a.status, statusNote: a.statusNote, replyTrust: a.replyTrust, trend: a.trend,
      id: a.id, handle: a.handle, platform: a.platform, platformName: platformName(a.platform), platformIcon: platformSrc(a.platform), avatar:avatarSrc(a.id),
      phone: ctx.phones.find(p => p.id === a.phoneId)?.name ?? a.phoneId,
      region: a.country ? (a.country === "CN" ? "cn" : "gl") : ctx.phones.find(p => p.id === a.phoneId)?.region ?? "cn",
      blocked: ["bad", "paused"].includes(a.status) ? a.statusNote || "账号不可用" : "",
    }));
    const independent:SpaceAccount[]=web?.bindings.filter(b=>b.standalone&&b.valid).map(b=>{
      const global=!!web.sites.find(s=>s.id===b.platform)?.global;
      return {
        id:b.id,handle:b.handle,platform:b.platform,platformName:platformName(b.platform),platformIcon:platformSrc(b.platform),
        browser:{standalone:true,id:b.id,global,identity:b.identity,samples:b.samples},
        phoneId:"",phone:global?"海外浏览器":"国内浏览器",region:global?"gl":"cn",publishZone:global?"UTC":"Asia/Shanghai",
        personaId:b.id,personaName:b.handle,topic:"",status:"ok",statusNote:b.detail,blocked:"",
        followers:null,delta:null,replyTrust:null,
      }
    })??[];
    if(id==="broadcast")props.accounts=[...props.accounts,...independent];
    if(id==="ops")props.browserAccounts=independent;
    props.addAccount = () => ctx.addAccount();
  }
  if (capabilities.includes("publish")) props.publish = {
    ...publish,
    scheduled: ctx.scheduled,
    browserJobs:web?.jobs,
    browserResults:web?.results,
    async recoverLink(task,url){
      try { await browser(url===undefined?{op:"recover",task}:{op:"confirmLink",task,url}) }
      finally {ctx.refresh()}
    },
    async browserAction(task,action){
      try {
        if(action==="done"||action==="cancel")return await browser({op:"resolve",task,published:action==="done"});
        return await browser<string>({op:action,task});
      } finally {ctx.refresh()}
    },
    async schedule(copies,origin) { await loop.schedulePosts(copies,origin); ctx.refresh(); },
    async cancelSchedule(id) { await loop.cancelScheduledPost(id); ctx.refresh(); },
    receipts:ctx.today?.cycle?.work.filter(w=>w.taskId&&w.threadId).map(recordFor),
    async history(){
      const histories=await Promise.all(accounts.map(a=>cycle.history(a.id)));
      return histories.flat().filter(w=>w.space==="broadcast" && w.taskId && w.submittedAt!=null).map(recordFor);
    },
    async status(receipt){
      const result=await publish.status(receipt);
      const w=ctx.today?.cycle?.work.find(w=>w.taskId===receipt.taskId);
      if(result.state==="failed" || result.state==="stopped")return result;
      return {...result,detail:w?.verification?"已核实公开 · "+phase[w.state]:w?.submittedAt?"已提交 · 待核实公开":result.detail};
    },
    async submit(post,fingerprint,origin){
      const jobs=await loop.publishPost(post,fingerprint,origin);
      ctx.refresh();
      return jobs;
    },
    viewPhone(id,onReturn) {
      const account=accounts.find(a=>a.id===id);
      if(!account||!ctx.phones.some(p=>p.id===account.phoneId)){ onReturn(); return ctx.toast("原账号的手机不可用",true); }
      ctx.pip(account.phoneId,onReturn);
    },
    openThread(thread) { select(thread); ctx.openChat(); },
  };
  return <SpaceError><Suspense fallback={<p className="page">正在打开空间…</p>}><Page {...props} /></Suspense></SpaceError>;
}
