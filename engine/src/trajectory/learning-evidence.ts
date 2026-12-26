import type { AnyTrajectoryEvent } from "./events.ts";

const environmentErrors = new Set([
  "device_offline",
  "device_unauthorized",
  "tree_timeout",
  "tree_unavailable",
  "input_unavailable",
  "app_crashed",
  "receipt_unavailable",
  "app_not_installed",
  "takeover",
  "human_only",
]);

/** 只决定能否给复用路径记分。保留独立的示范学习与事故处理。 */
export function inconclusive(events: readonly AnyTrajectoryEvent[]): boolean {
  return events.some((e) => {
    switch (e.type) {
      case "RunStarted":
        return e.payload.origin === "shadow";
      case "RunFinished":
        return e.payload.outcome === "aborted" || e.payload.prelim_failure_tag === "environment";
      case "ModelCalled":
        return e.payload.timed_out || /^错误：/.test(e.payload.output);
      case "ActionExecuted":
        return (
          !!e.payload.outcome_unknown ||
          !!e.payload.gate_id ||
          environmentErrors.has(e.payload.error_code ?? "") ||
          (!e.payload.ok && /输入法不是 ADBKeyBoard/.test(e.payload.error ?? ""))
        );
      case "CompensationExecuted":
        return !!e.payload.outcome_unknown;
      case "AssistanceResolved":
        return e.payload.outcome === "cancelled";
      case "SubgoalFailed":
        return e.payload.rule_results?.cancelled === true;
      case "AssistanceRequested":
        return e.payload.kind !== "clarify";
      case "TakeoverStarted":
      case "HumanActionObserved":
      case "RunInterrupted":
        return true;
      default:
        return false;
    }
  });
}

/** 任务在片段结束后失败，已走通的片段没有得到新的端到端验证。 */
export function failedAfterReplay(events: readonly AnyTrajectoryEvent[], last: string): boolean {
  const receipt = events.findIndex((e) => e.type === "ActionExecuted" && e.causation_id === last && e.payload.ok);
  return receipt >= 0 && events.slice(receipt + 1).some((e) => e.type === "ActionRequested" && !e.payload.replay && !e.payload.via_skill);
}
