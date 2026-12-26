import type { AnyTrajectoryEvent } from "../trajectory/events.ts";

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
