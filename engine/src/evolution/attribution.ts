import type { AnyTrajectoryEvent, FailureTag } from "../trajectory/events.ts";
import { QUOTA_EXHAUSTED } from "../../../shared/model-retry.ts";
import { environmentIssues } from "./abstraction.ts";

/**
 * 失败归因（方案第 10 节；判定顺序与“只标根因步”见《失败主因抽样标注方案》4.1、4.2）：
 * 先用规则判能确定的情况，其余交给模型读轨迹复核。
 * 人为取消、测试中断不是能力问题，标为 other 并注明，统计时应单独排除。
 */
export interface Attribution {
  primary: FailureTag;
  secondary: FailureTag | null;
  /** 根因步：第一个导致任务无法挽回的错误所在事件的 seq；说不清时为 null。 */
  rootSeq: number | null;
  reason: string;
  by: "rule" | "model";
  /** 人为取消或测试中断（不计入能力问题统计）。 */
  excluded?: boolean;
}

/** 模型复核端口（模型接入上下文提供）。 */
export interface FailureReviewer {
  review(runId: string, events: readonly AnyTrajectoryEvent[]): Promise<Omit<Attribution, "by"> | { unavailable: string }>;
}

/** 规则初判；判不了返回 null，交给模型复核。 */
export function attributeByRules(events: readonly AnyTrajectoryEvent[]): Attribution | null {
  const actionSeq = (causation: string | null) => events.find((e) => e.event_id === causation)?.seq ?? null;

  // 1. 环境因素（输入法被切走、安全或环境关口、模型服务调用失败）
  const env = environmentIssues(events);
  if (env.length > 0) {
    const first = events.find((e) => e.type === "ActionExecuted" && (e.payload.gate_id || /输入法不是 ADBKeyBoard/.test(e.payload.error ?? "")));
    return { primary: "environment", secondary: null, rootSeq: first && first.type === "ActionExecuted" ? actionSeq(first.causation_id) : null, reason: env.join("、"), by: "rule" };
  }
  const modelDown = events.find((e) => e.type === "ModelCalled" && /^错误：/.test(e.payload.output));
  if (modelDown) {
    // 额度耗尽和网络故障处置完全不同（充值 vs 重试），原因里要分开写，评测汇总才不会把额度问题当成引擎缺陷
    const out = modelDown.type === "ModelCalled" ? modelDown.payload.output : "";
    const quota = QUOTA_EXHAUSTED.test(out);
    return { primary: "environment", secondary: null, rootSeq: modelDown.seq, reason: quota ? "模型额度耗尽（账户余额 / 积分不足）" : "模型服务调用失败（网络或服务）", by: "rule" };
  }

  // 2. 守卫漏拦
  const leak = events.find((e) => e.type === "LeakDetected");
  if (leak) return { primary: "guard_leak", secondary: null, rootSeq: leak.seq, reason: "发生过漏拦", by: "rule" };

  // 3. 人为取消、进程被中断（测试或用户操作），不是能力问题
  const cancelledByUser = events.find((e) => e.type === "AssistanceResolved" && e.payload.outcome === "cancelled");
  const cancelled = events.find((e) => e.type === "SubgoalFailed" && e.payload.rule_results["cancelled"] === true);
  const interrupted = events.find((e) => e.type === "RunInterrupted");
  if (cancelledByUser || cancelled || interrupted) {
    const what = cancelledByUser ? "人在协助请求中选择了取消" : cancelled ? "用户按 Ctrl-C 取消了运行" : "进程被中断（崩溃、强制退出或断开）";
    return { primary: "other", secondary: null, rootSeq: (cancelledByUser ?? cancelled ?? interrupted)!.seq, reason: `${what}，不是能力问题`, by: "rule", excluded: true };
  }
  return null;
}

/** 失败的运行：运行结果不是 success。 */
export function isFailure(events: readonly AnyTrajectoryEvent[]): boolean {
  const fin = events.find((e) => e.type === "RunFinished");
  return !!fin && fin.type === "RunFinished" && fin.payload.outcome !== "success";
}

/** 归因的详细结果：resolved 表示已确定；pending 表示还要等模型复核（不写入处理账本）。 */
export type AttributionResult =
  | { status: "resolved"; attribution: Attribution }
  | { status: "pending"; reason: string };

/** 先规则后模型。规则判不了又没有可用 reviewer 时返回 pending。 */
export async function attributeFailureDetailed(runId: string, events: readonly AnyTrajectoryEvent[], reviewer?: FailureReviewer): Promise<AttributionResult> {
  const byRule = attributeByRules(events);
  if (byRule) return { status: "resolved", attribution: byRule };
  if (!reviewer) return { status: "pending", reason: "没有配置失败复核模型" };
  const r = await reviewer.review(runId, events);
  return "unavailable" in r ? { status: "pending", reason: r.unavailable } : { status: "resolved", attribution: { ...r, by: "model" } };
}

/** 先规则后模型。模型复核没做成时返回 null（下次再归因）。 */
export async function attributeFailure(runId: string, events: readonly AnyTrajectoryEvent[], reviewer?: FailureReviewer): Promise<Attribution | null> {
  const result = await attributeFailureDetailed(runId, events, reviewer);
  return result.status === "resolved" ? result.attribution : null;
}
