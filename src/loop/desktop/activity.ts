import { useEffect, useState } from "react";
import {
  ago,
  loop,
  onComputerTask,
  onErrand,
  snapshots,
  skillTitle,
  type Approval,
  type Assigned,
  type ComputerTask,
  type PhoneTask,
  type RunView,
} from "../api";
import type { Ctx } from "../LoopApp";
import type { Item } from "./model";

type Job = ComputerTask | PhoneTask;
const liveJob = (job: Job) => ["running", "queued", "waiting", "asking", "need_you", "paused"].includes(job.status);
const currentPhone = (job: { status: string }) => ["queued", "running", "asking", "need_you", "paused"].includes(job.status);
function jobItem(job: Job): Item {
  const phone = "phoneId" in job;
  const status = phone && job.status === "running" && !job.runId && job.mode !== "browser" ? "queued"
    : job.status === "running" ? "active"
    : job.status === "asking" && phone && job.mode === "sma" && !job.question ? "queued"
    : job.status === "asking" || job.status === "need_you" ? "waiting" : job.status;
  return {
    key: (phone ? "phone:" : "computer:") + job.id,
    title: job.goal,
    status,
    thread: job.threadId,
    phone: phone ? job.phoneId : undefined,
    run: phone ? (job.runId ?? undefined) : undefined,
    steps: job.steps.length,
    detail: (phone && job.question?.text) || job.error || job.result || job.steps[job.steps.length - 1],
  };
}

export function useActivity(ctx: Ctx, active: boolean, approval?: Approval) {
  const [assigned, setAssigned] = useState<Assigned>();
  const [runs, setRuns] = useState<RunView[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [stale, setStale] = useState(false);
  const { today } = ctx;
  useEffect(() => {
    if (!active) {
      setAssigned(undefined);
      setJobs([]);
      setRuns([]);
      setStale(false);
      return;
    }
    if (!today) return;
    let live = true;
    Promise.all([snapshots.assigned(today), snapshots.runs(today, false)])
      .then(([board, history]) => {
        if (live) {
          setAssigned(board);
          setRuns(history);
          setStale(false);
        }
      })
      .catch(() => {
        if (live) setStale(true);
      });
    return () => {
      live = false;
    };
  }, [today, active]);
  const ids = [
    ...new Set(
      assigned?.oneOffs?.filter(currentPhone).map((t) => t.threadId),
    ),
  ];
  const key = JSON.stringify(ids);
  useEffect(() => {
    if (!active) return;
    let live = true;
    const merge = (job: Job) => {
      if (live) setJobs((prev) => [job, ...prev.filter((t) => t.id !== job.id)].slice(0, 60));
    };
    const offPhone = onErrand(merge);
    const offComputer = onComputerTask(merge);
    for (const id of ids)
      void loop
        .errands(id)
        .then((rows) => {
          if (live)
            setJobs((prev) => [...prev, ...rows.filter((t) => liveJob(t) && !prev.some((job) => job.id === t.id))]);
        })
        .catch(() => {});
    return () => {
      live = false;
      offPhone();
      offComputer();
    };
  }, [active, key]);

  const todos: Item[] = [];
  const tasks: Item[] = [];
  if (approval)
    todos.push({
      key: "approval:" + approval.id,
      approval: true,
      title: approval.preview?.label || approval.questions?.[0]?.header || "操作等待授权",
      status: "waiting",
      detail: "回到工作台核对详情后确认",
      thread: approval.threadId,
    });
  for (const a of today?.asks ?? [])
    todos.push({
      key: "ask:" + a.id,
      row: a.id,
      title: a.title,
      detail: a.body,
      status: "waiting",
      phone: a.phoneId ?? undefined,
      thread: a.payload?.threadId,
    });
  for (const d of today?.drafts ?? [])
    todos.push({
      key: "draft:" + d.id,
      row: d.id,
      title: d.handle + " · 等待审核",
      detail: d.text,
      status: "waiting",
      phone: d.phoneId,
    });
  for (const p of ctx.phones)
    if (p.waitingBack)
      todos.push({
        key: "lost:" + p.id,
        title: p.name + " 已断开",
        status: "failed",
        phone: p.id,
        detail: "等待手机重新连接",
      });
  for (const item of assigned?.oneOffs ?? []) {
    if (!currentPhone(item)) continue;
    const job = jobs.find((j) => j.id === item.id);
    if (job && !liveJob(job)) continue;
    tasks.push(
      job
        ? jobItem(job)
        : {
            key: "phone:" + item.id,
            phone: item.phoneId,
            thread: item.threadId,
            title: item.title,
            detail: item.question ?? undefined,
            status: item.status === "running" ? "active" : item.status === "paused" || item.status === "queued" ? item.status : "waiting",
          },
    );
  }
  for (const job of jobs) {
    if (!liveJob(job)) continue;
    const item = jobItem(job);
    if (!tasks.some((t) => t.key === item.key)) tasks.push(item);
  }
  for (const run of assigned?.upcoming ?? []) {
    if (tasks.some((t) => t.run === run.id)) continue;
    const history = runs.find((r) => r.id === run.id);
    tasks.push({
      key: "run:" + run.id,
      run: run.id,
      thread: run.originThread ?? undefined,
      phone: run.phoneId,
      title: [run.handle, skillTitle(run.skillId)].filter(Boolean).join(" · "),
      steps: history?.steps,
      detail: run.blocked || (run.startedAt ? ago(run.startedAt) + "开始" : "等待排期执行"),
      status: run.status === "running" ? "active" : run.status === "waiting" ? "waiting" : "queued",
    });
  }
  for (const p of ctx.phones)
    if (p.running && !tasks.some((t) => t.phone === p.id && (t.status === "active" || t.title === p.running))) {
      tasks.push({ key: "live:" + p.id, title: p.running, detail: p.name, phone: p.id, status: "active" });
    }
  for (const t of tasks)
    if (t.status === "waiting" && !todos.some((i) => i.thread && i.thread === t.thread)) todos.push(t);
  const priority = { waiting: 0, active: 1, paused: 2, queued: 3, done: 4, failed: 5, stopped: 6 };
  tasks.sort((a, b) => priority[a.status] - priority[b.status]);
  // A finished one-off may have no run record. Keep its checkmark in the same list.
  const seen = new Set(tasks.map(t => t.run));
  const recent: { item: Item; at: number }[] = [];
  for (const job of jobs) {
    if (!["done", "failed", "stopped"].includes(job.status)) continue;
    const item = jobItem(job);
    if (item.run && seen.has(item.run)) continue;
    seen.add(item.run);
    recent.push({ item, at: job.endedAt ?? job.createdAt });
  }
  for (const run of runs) {
    if (!run.endedAt || seen.has(run.id)) continue;
    seen.add(run.id);
    recent.push({
      at: run.endedAt,
      item: {
        key: "run:" + run.id,
        run: run.id,
        phone: run.phoneId,
        thread: run.originThread ?? undefined,
        title: [run.handle, skillTitle(run.skillId)].filter(Boolean).join(" · "),
        steps: run.steps,
        status: run.status === "done" ? "done" : run.status === "failed" ? "failed" : "stopped",
        detail: run.error || ago(run.endedAt),
      },
    });
  }
  tasks.push(...recent.sort((a,b) => b.at - a.at).slice(0,6).map(r => r.item));
  return { todos, tasks, stale, loaded: assigned !== undefined };
}
