/**
 * 用户确认待确认动作之后的提交任务（D-11）：在被守卫拦下的那个目标上再点一次，标记为提交点。
 * 提交前，循环会从屏幕上取出要提交的内容，与用户确认的内容核对，不一致就不提交、退回待确认；
 * 守卫只放行与已确认动作一致的那一个动作（同一原语、同一对象）。
 */
import type { PendingAction } from "../governance/pending-action.ts";
import type { Scope, TargetElement } from "../trajectory/events.ts";
import type { Planner, TaskSpec } from "./loop.ts";

export interface DraftedAction {
  primitive: string;
  args: Record<string, unknown>;
  target: TargetElement | null;
}

export function submissionTask(pa: PendingAction, drafted: DraftedAction, opts: { runId: string; scope: Scope; deviceId: string }): { task: TaskSpec; planner: Planner } {
  let tried = false;
  const planner: Planner = {
    async next() {
      // 只点一次：没成功就结束，不在提交任务里自由发挥
      if (tried) return { kind: "subgoal_failed", reason: "提交点已尝试过" };
      tried = true;
      return {
        kind: "act",
        action: {
          primitive: drafted.primitive,
          channel: drafted.target ? "L1" : "L0",
          args: drafted.args,
          target: drafted.target,
          targetKey: pa.targetKey,
          inverse: null,
          intent: { ...pa.intent },
          commit: true,
        },
      };
    },
  };
  const task: TaskSpec = {
    runId: opts.runId,
    scope: opts.scope,
    deviceId: opts.deviceId,
    trigger: "submission",
    mode: "execution",
    taskText: `提交已确认的动作：${pa.intent.content}`,
    pendingActionId: pa.id,
    subgoals: [{ id: "submit", description: "在原来的提交点提交已确认的内容", acceptanceRules: ["提交动作执行成功"], accept: () => false, maxAttempts: 1 }],
  };
  return { task, planner };
}
