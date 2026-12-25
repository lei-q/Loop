import { useLayoutEffect, useRef, useState } from "react";
import type { PhoneTask, PlanStep } from "../api";
import { Icon } from "./icons";
import { useQuietMinutes } from "./useQuietMinutes";

const labels = { done: "已完成", doing: "进行中", failed: "未完成", todo: "待办", skipped: "已跳过" };

function status(step: PlanStep, job: PhoneTask | undefined, approval: boolean) {
  if (step.status !== "doing") return labels[step.status];
  if (approval) return "等你确认";
  if (job?.status === "asking" && job.mode === "sma" && !job.question) return "已排队";
  if (job?.status === "asking" || job?.status === "need_you") return "等你处理";
  if (job?.status === "paused") return "已暂停";
  if (job?.status === "stopped") return "已停止";
  if (job?.status === "done" || job?.status === "failed") return "等待同步";
  return labels.doing;
}

type Props = {
  plan: PlanStep[];
  errands: PhoneTask[];
  approval: boolean;
  stale: boolean;
  activity: string;
};

export function TaskPlan({ plan, errands, approval, stale, activity }: Props) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const rows = plan.map(step => {
    const job = errands.find(e => e.id === step.errandId);
    return { step, job, label: status(step, job, approval) };
  });
  const done = rows.filter(r => r.step.status === "done").length;
  const skipped = rows.filter(r => r.step.status === "skipped").length;
  const failed = rows.filter(r => r.step.status === "failed");
  const doing = rows.filter(r => r.step.status === "doing");
  const todo = rows.filter(r => r.step.status === "todo");
  const active = doing.find(r => r.label === labels.doing);
  const focus = failed[0] ?? doing.find(r => r.label !== labels.doing) ?? active ?? todo[0];
  const next = [...doing, ...todo].find(r => r !== focus);
  const long = plan.length > 3;
  const open = expanded ?? (!long && !!focus);
  const preview = !open && long && !!focus;
  const visible = preview ? rows.filter(r => r === focus || r === next) : rows;

  const job = active?.job;
  // A linked phone persists its latest activity, even before its details finish loading.
  const signal = active?.step.errandId && active.step.updatedAt ? active.step.errandId
    : job ? JSON.stringify([job.id, job.status, job.steps.length, job.steps[job.steps.length - 1]]) : activity;
  const quiet = useQuietMinutes(!!active,
    JSON.stringify([active?.step.seq, active?.step.text, active?.step.note, signal]), active?.step.updatedAt);
  const moving = !!active && !stale && !quiet;
  const label = (row: typeof rows[number]) => {
    if (row.step.status === "doing" && stale) return "待核实";
    if (row === active && quiet) return quiet + " 分钟无更新";
    if (preview && row === next && row.step.status === "todo") return "下一项";
    return row.label;
  };
  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!box || !row) return;
    if (row.offsetTop < box.scrollTop || row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = Math.max(0, row.offsetTop - (box.clientHeight - row.offsetHeight) / 2);
    }
  }, [focus?.step.seq, open]);

  return <section className="plan" aria-label="任务进度" data-motion={moving ? "running" : quiet && !stale ? "quiet" : "idle"}>
    <button className="plan-h" onClick={() => setExpanded(!open)} aria-expanded={open}>
      <strong>任务进度</strong>
      <span className="plan-n" aria-live="polite">已完成 {done}/{plan.length}{!!skipped && " · 跳过 " + skipped}{!!failed.length && " · 失败 " + failed.length}</span>
      <span className="plan-bar" aria-hidden>
        <i style={{ width: (done / plan.length) * 100 + "%" }}/>
        {moving && <span className="plan-pulse" style={{ width: (100 / plan.length) + "%" }}/>}
      </span>
      {!open && !preview && focus && <span className="plan-current">{label(focus)} · {focus.step.text}</span>}
      {long && <span className="plan-switch">{open ? "收起" : "查看全部"}</span>}
      <Icon name={open ? "chevronUp" : "chevronDown"} size={15}/>
    </button>
    <ol className={"plan-l" + (preview ? " preview" : "")} ref={list} hidden={!open && !preview} aria-label={preview ? "当前重点" : "任务清单"}>
      {visible.map(row => {
        const s = row.step;
        const state = s.status !== "doing" ? s.status : row === active && moving ? "doing" : "waiting";
        return <li key={s.seq + s.text} className={"plan-s " + state} aria-current={row === focus ? "step" : undefined}>
          <span className="plan-m" aria-hidden>
            {s.status === "done" ? <Icon name="check" size={13}/> : s.status === "failed" ? "!" : s.status === "skipped" ? "–" : state === "waiting" ? <Icon name="clock" size={13}/> : null}
          </span>
          <div><span className="plan-title">{s.text}</span>
            {s.note && (s.status === "failed" ? <div className="plan-note">{s.note}</div>
              : !preview && <details><summary>查看{s.status === "done" ? "结果" : "说明"}</summary><div className="plan-note">{s.note}</div></details>)}
          </div>
          <span className="plan-status" aria-live={row === focus ? "polite" : undefined}>{label(row)}</span>
        </li>;
      })}
    </ol>
  </section>;
}
