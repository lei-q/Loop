import { useEffect, useRef, useState } from "react";
import { ago, snapshots, skillTitle, type Assigned, type PhoneView } from "../api";
import type { Ctx } from "../LoopApp";
import { select } from "../pages/chatStore";
import { Icon } from "./icons";
import { WaitBack } from "./WaitBack";

interface Activity {
  key: string;
  summary: string;
  detail?: string;
  phone?: PhoneView;
  thread?: string | null;
  asking?: boolean;
  runId?: string;
  running?: boolean;
}

// Only interruptions and live work belong here. Inbox and history stay in 今天.
function activities(ctx: Ctx, assigned: Assigned | undefined): Activity[] {
  const interruptions: Activity[] = [];
  const running: Activity[] = [];
  const phones = new Map(ctx.phones.map(p => [p.id, p]));
  for (const phone of ctx.phones) {
    if (phone.waitingBack) {
      interruptions.push({ key: "lost:" + phone.id, phone, summary: `${phone.name} 已断开，任务正在等它重连` });
    } else if (ctx.taken.includes(phone.id)) {
      interruptions.push({ key: "taken:" + phone.id, phone, summary: ctx.remoteControl[phone.id]?phone.name+" · 接管端 "+ctx.remoteControl[phone.id]:`你正在接管「${phone.name}」`, detail: "操作完成后，请在接管端交还给 Loop。" });
    }
  }
  for (const task of assigned?.oneOffs ?? []) {
    const phone = phones.get(task.phoneId);
    if (phone?.waitingBack) continue;
    const item = { key: "task:" + task.id, phone, thread: task.threadId };
    if (task.status === "asking") {
      interruptions.push({ ...item, asking: true, summary: task.question || "请确认 · " + task.title,
        detail: task.question ? task.title : "请在原对话里核对任务详情。" });
    } else if (!ctx.taken.includes(task.phoneId)) {
      if (task.status === "need_you") {
        interruptions.push({ ...item, summary: `${phone?.name ?? "手机"} · ${task.question || "请接管手机"}`, detail: task.title });
      } else if (task.status === "running") {
        running.push({ ...item, running: true, summary: "正在执行 · " + task.title });
      }
    }
  }
  for (const run of assigned?.upcoming ?? []) {
    if (run.status !== "waiting" && run.status !== "running") continue;
    const phone = phones.get(run.phoneId);
    if (phone?.waitingBack || ctx.taken.includes(run.phoneId)) continue;
    const item = { key: "run:" + run.id, phone, thread: run.originThread, runId: run.id };
    const name = run.handle || phone?.name || "Loop";
    const task = skillTitle(run.skillId);
    if (run.status === "waiting") {
      interruptions.push({ ...item, summary: `${name} · ${run.blocked || "等待你介入"}`, detail: `暂停在「${task}」` });
    } else {
      running.push({ ...item, running: true, summary: `${name} 正在执行「${task}」`,
        detail: run.startedAt ? ago(run.startedAt) + "开始" : undefined });
    }
  }
  return [...interruptions, ...running];
}

function ActivityDetails({ item, ctx, close }: { item: Activity; ctx: Ctx; close: () => void }) {
  const { phone, thread, runId } = item;
  const [detail, setDetail] = useState("");
  useEffect(() => {
    let live = true;
    if (runId && ctx.today && item.running) {
      snapshots.runs(ctx.today, false).then(runs => {
        const run = runs.find(r => r.id === runId && r.status === "running");
        if (live) setDetail(run ? `已执行 ${run.steps} 步` : "");
      }).catch(() => { if (live) setDetail(""); });
    }
    return () => { live = false; };
  }, [ctx.today, runId, item.running]);

  return <>
    <b>{item.summary}</b>
    {phone?.waitingBack ? <WaitBack phone={phone} /> :
      (item.detail || detail) && <div className="dim">{[item.detail, detail].filter(Boolean).join(" · ")}</div>}
    <div className="top-actions">
      {thread && <button className="btn sm" onClick={() => { close(); select(thread); ctx.openChat(); }}>
        {item.asking ? "去原对话处理" : "打开原对话"}
      </button>}
      {runId && <button className="btn sm" onClick={() => { close(); ctx.trace(runId); }}>查看执行过程</button>}
      {phone && <button className="btn sm" onClick={() => { close(); ctx.pip(phone.id); }}>查看手机</button>}
    </div>
  </>;
}

// The mark and the command bar must agree about what is actually running.
export function useTopActivity(ctx: Ctx, stale: boolean, enabled: boolean) {
  const [assigned, assign] = useState<Assigned | null>();
  const today = enabled ? ctx.today : null;
  useEffect(() => {
    if (!today) { assign(undefined); return; }
    let live = true;
    snapshots.assigned(today).then(a => { if (live) assign(a); })
      .catch(() => { if (live) assign(null); });
    return () => { live = false; };
  }, [today]);

  const failed = stale || assigned === null;
  const items = failed ? [] : activities(ctx, assigned);
  return { items, failed, assigned };
}

export function TopCommandBar({ ctx, activity }: { ctx: Ctx; activity: ReturnType<typeof useTopActivity> }) {
  const [selected, setSelected] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { items, failed, assigned } = activity;
  const index = items.findIndex(i => i.key === selected);
  const open = index >= 0;
  const item = items[open ? index : 0];
  const close = () => setSelected(null);
  useEffect(() => {
    if (!open) { close(); return; }
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        trigger.current?.focus();
      } else if ((e.ctrlKey || e.metaKey) && ["j", "k"].includes(e.key.toLowerCase())) close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  return <div className="top-command" ref={root}>
    {item && <span className={`pd ${item.running ? "or" : "need"}`} aria-hidden />}
    <span className="top-status-copy" title={item?.summary}>
      {failed ? "任务状态刷新失败" : item?.summary ?? (assigned ? "当前没有任务在执行" : "正在读取任务状态")}
    </span>
    {failed ? <button className="tbb top-status" title="重试" onClick={ctx.refresh}><Icon name="refresh" size={14} /></button> :
      item && <button className="tbb top-status" ref={trigger} title={open ? "收起任务详情" : "查看任务详情"}
        aria-expanded={open} onClick={() => setSelected(open ? null : item.key)}>
        <Icon name={open ? "chevronUp" : "chevronDown"} size={14} />
      </button>}
    {open && <div className="top-popover" role="region" aria-label="当前任务" data-nodrag="">
      <div className="top-popover-heading">
        <span>{item.phone ? "手机 · " + item.phone.name : "当前任务"}</span>
        {items.length > 1 && <>
          <button className="tbb" aria-label="上一项" onClick={() => setSelected(items[(index + items.length - 1) % items.length].key)}><Icon name="arrowLeft" size={14} /></button>
          {index + 1} / {items.length}
          <button className="tbb" aria-label="下一项" onClick={() => setSelected(items[(index + 1) % items.length].key)}><Icon name="arrowRight" size={14} /></button>
        </>}
      </div>
      <ActivityDetails key={item.key + ":" + !!item.running} item={item} ctx={ctx} close={close} />
    </div>}
  </div>;
}
