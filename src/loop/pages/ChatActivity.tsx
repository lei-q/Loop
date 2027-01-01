import { useEffect, useState } from "react";
import type { ComputerTask, PhoneTask, ThinkingItem } from "../api";
import type { Pending } from "./chatStore";

type Props = {
  pending?: Pending;
  phone?: PhoneTask;
  computer?: ComputerTask;
  reviewing: boolean;
  stopping: boolean;
  running: boolean;
};

// Older snapshots only carry labels. Only these two transient discovery
// notices can repeat within the same burst; real actions are never deduped.
function isAnalysis(label: string) {
  return label === "正在判断需要哪些技能" || label === "正在判断需要哪些工具";
}

export function progressTimeline(timeline: ThinkingItem[]) {
  const seen = new Set<string>();
  return timeline.filter(item => {
    if (item.t !== "step" || !isAnalysis(item.label)) {
      seen.clear();
      return true;
    }
    if (seen.has(item.label)) return false;
    seen.add(item.label);
    return true;
  });
}

// Only report events received from the host. Turning on thinking mode doesn't mean a model has responded.
function activity({ pending, phone, computer, reviewing, stopping, running }: Props) {
  if (stopping || pending?.stopping) return { label: "正在停止", detail: "等待当前操作结束" };
  if (reviewing) return { label: "等待你确认", detail: "请核对上方执行计划" };
  if (phone) {
    const paused = phone.status === "paused";
    const needs = phone.status === "need_you" || !!phone.question;
    const label = needs
      ? "等待你处理"
      : paused
        ? "手机任务已暂停"
        : phone.status === "asking"
          ? "手机任务排队中"
          : phone.mode === "browser"
            ? "正在操作浏览器"
            : "正在操作手机";
    return {
      label,
      detail: needs ? "请查看任务卡片" : phone.steps[phone.steps.length - 1],
      since: phone.createdAt,
      count: phone.steps.length,
    };
  }
  if (computer)
    return {
      label:
        computer.status === "waiting" ? "等待你确认" : computer.status === "queued" ? "电脑任务排队中" : "正在操作电脑",
      detail: computer.steps[computer.steps.length - 1],
      count: computer.steps.length,
      since: computer.startedAt ?? computer.createdAt,
    };
  const latest = pending?.timeline?.[pending.timeline.length - 1];
  const since = pending?.at;
  if (pending?.phase === "reply") return { label: "正在回复", since };
  if (pending?.phase === "think") return { label: "正在思考", since };
  if (latest?.t === "step") return { label: "正在处理", detail: latest.label, since };
  if (pending?.stream?.trim()) return { label: "正在回复", since };
  if (latest?.t === "think") return { label: "正在思考", since };
  if (running) return { label: "任务执行中", detail: "等待下一步结果", since };
  return { label: pending ? "已发送，等待回应" : "正在处理请求", since };
}

export function ChatActivity(props: Props) {
  const { label, detail, since, count } = activity(props);
  // Discovery is a live status, not an execution step. Keep the latest
  // status in the header and leave room in the list for actual operations.
  const steps = props.phone?.steps ?? props.computer?.steps ??
    (props.pending?.timeline ?? []).flatMap(x => x.t === "step" && !isAnalysis(x.label) ? [x.label] : []);
  const currentInHead = !props.phone && !props.computer && detail != null;
  const recent = currentInHead && detail === steps[steps.length - 1] ? steps.slice(-4, -1) : steps.slice(-4);
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!since) return;
    tick(Date.now());
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return (
    <div className="chat-activity" data-testid="chat-activity">
      <div className="activity-head" role="status" aria-live="polite">
        <b>{label}</b>
        {detail && <span title={detail}>{detail}</span>}
        <div className="activity-meta">
          {!!count && <small>已记录 {count} 步</small>}
          {since != null && <time title="自本次请求或任务开始计时">已用 {Math.max(0, Math.floor((now - since) / 1000))} 秒</time>}
        </div>
      </div>
      {recent.length > 0 && <ol className="activity-steps" aria-label="最近执行步骤">
        {recent.map((step, i) => <li key={`${step}-${i}`} className={!currentInHead && i === recent.length - 1 ? "current" : ""}>
          <i aria-hidden /> <span title={step}>{step}</span>
        </li>)}
      </ol>}
    </div>
  );
}
