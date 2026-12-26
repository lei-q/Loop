import type { AnyTrajectoryEvent } from "../trajectory/events.ts";
import { knowledgeBaseline } from "../knowledge/app-profile.ts";

/** 微信旧轨迹缺少完整输入语义。含会话或无法核对的页面只计任务汇总，避免退回通用点击样本。 */
export function canSamplePages(events: readonly AnyTrajectoryEvent[]): boolean {
  const app = "com.tencent.mm";
  const start = events.find(e => e.type === "RunStarted")?.payload;
  const wechat = start?.target_app === app;
  if (wechat && start.knowledge_version !== knowledgeBaseline(app)) return false;
  let observed = false;
  for (const event of events) {
    if (event.type !== "ObservationTaken" || event.payload.package !== app) continue;
    const frame = event.payload;
    if (!wechat || !frame.features || !frame.screen_visible || frame.activity?.endsWith(".ChattingUI")) return false;
    observed = true;
  }
  return !wechat || observed;
}

export function trafficCounts() {
  return { direct: 0, scheduled: 0, reuse: 0, fallback: 0, human: 0, uncertain: 0 };
}

export type Traffic = ReturnType<typeof trafficCounts>;

/** 一次真实使用只占一个分母。发生偏离后确实调用过决策模型才记为补做。 */
export function trafficSource(events: readonly AnyTrajectoryEvent[]): keyof Traffic | null {
  const start = events.find(e => e.type === "RunStarted")?.payload;
  if (!start || start.origin === "shadow" || start.origin === "revalidation" || start.read_only ||
      start.demonstration_run_id || !["user", "daily_plan"].includes(start.trigger)) return null;
  let reuse = !!start.playbook_id;
  let human = false;
  let deviated = false;
  let fallback = false;
  for (const event of events) {
    switch (event.type) {
      case "ActionExecuted":
      case "CompensationExecuted":
        if (event.payload.outcome_unknown) return "uncertain";
        break;
      case "RunInterrupted":
        return "uncertain";
      case "TakeoverStarted":
      case "HumanActionObserved":
      case "AssistanceRequested":
        human = true;
        break;
      case "ActionRequested":
        if (event.payload.via_skill || event.payload.replay) reuse = true;
        break;
      case "Escalated":
        if (event.payload.replay) deviated = true;
        break;
      case "ModelCalled":
        if (deviated && event.payload.role === "execution_decision") fallback = true;
        break;
    }
  }
  if (human) return "human";
  if (fallback) return "fallback";
  if (reuse || deviated) return "reuse";
  if (start.trigger === "daily_plan" || start.origin === "job") return "scheduled";
  return "direct";
}
