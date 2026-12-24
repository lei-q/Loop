import type { Observation } from "./loop.ts";
import type { RunRecorder } from "./run.ts";

/** 一次协助请求的内容（19.3）。 */
export interface AssistanceSpec {
  /** security：验证码、人脸、密码等安全关口；knowledge：小闭环用尽仍不会做，请人示范。 */
  kind: "security" | "knowledge" | "clarify";
  what: string;
  why: string;
  /** 完成标志的文字说明，展示给人。 */
  completionCondition: string;
  timeoutMs: number;
  /** 规则检测：观察结果满足即视为已完成。 */
  done(obs: Observation): boolean;
}

export type AssistanceOutcome = "completed" | "timeout" | "cancelled" | "skipped";

/** 人工通道端口：通知用户，并等待人处理（由宿主应用实现）。 */
export interface HumanChannel {
  /** 发出通知，返回实际送达的目标（如桌面通知、飞书群）。 */
  notify(req: { runId: string; timeoutMs: number; kind: AssistanceSpec["kind"]; what: string; why: string; completionCondition: string }): Promise<string[]>;
  /**
   * 等待人处理。等待期间应反复调用 check：返回 true 表示规则检测到已完成。
   * 人也可以主动点“完成”或“取消”。
   */
  wait(check: () => Promise<boolean>, timeoutMs: number): Promise<{ outcome: AssistanceOutcome; detectedBy: "rule" | "user" }>;
}

/**
 * 发起协助请求并等待结果：写 AssistanceRequested → 通知 → 等待（期间的观察照常记入轨迹，
 * 构成人的示范）→ 写 AssistanceResolved。等待期间运行处于等待协助状态，不能执行任何动作。
 */
export async function requestAssistance(
  rec: RunRecorder,
  channel: HumanChannel,
  observe: () => Promise<Observation>,
  subgoalId: string | null,
  spec: AssistanceSpec,
  /** 等待期间是否按完成标志观察屏幕。示范录制时要关掉：事件流运行时导出控件树会失败。 */
  opts: { observeWhileWaiting?: boolean } = {},
): Promise<AssistanceOutcome> {
  const notifyTargets = await channel.notify({ runId: rec.run.runId, timeoutMs: spec.timeoutMs, kind: spec.kind, what: spec.what, why: spec.why, completionCondition: spec.completionCondition });
  rec.record({
    type: "AssistanceRequested",
    source: "execution",
    causation_id: null,
    subgoal_id: subgoalId,
    payload: {
      kind: spec.kind,
      what: spec.what,
      why: spec.why,
      completion_condition: spec.completionCondition,
      timeout_s: Math.ceil(spec.timeoutMs / 1000),
      notify_targets: notifyTargets,
    },
  });
  const watch = spec.kind !== "clarify" && (opts.observeWhileWaiting ?? true);
  const { outcome, detectedBy } = await channel.wait(async () => (watch ? spec.done(await observe()) : false), spec.timeoutMs);
  rec.record({ type: "AssistanceResolved", source: "execution", causation_id: null, subgoal_id: subgoalId, payload: { outcome, detected_by: detectedBy } });
  return outcome;
}
